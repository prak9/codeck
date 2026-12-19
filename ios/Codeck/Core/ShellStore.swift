import Foundation
import Security
import SwiftUI
import LocalAuthentication
import UserNotifications

enum ShellMode: String, CaseIterable, Identifiable {
    case remote
    case terminal

    var id: String { rawValue }
    var path: String { self == .remote ? "/remote.html" : "/" }
    var label: String { self == .remote ? "Remote" : "终端" }
}

enum ShellAPIError: LocalizedError {
    case invalidURL
    case unauthorized
    case untrustedCertificate(ServerCertificateInfo)
    case serverError(Int, String)
    case transport(String)

    var errorDescription: String? {
        switch self {
        case .invalidURL: return "服务器地址格式无效，请填写完整的 https:// 地址。"
        case .unauthorized: return "访问令牌无效或无 owner 权限。"
        case .untrustedCertificate(let info): return "服务器使用自签名证书（\(info.host)），请核对指纹后信任。"
        case .serverError(_, let msg): return msg
        case .transport(let msg): return "网络连接失败：\(msg)"
        }
    }
}

struct ShellReleaseInfo: Codable {
    let version: String?
    let build: Int?
    let changelog: String?
    let downloadUrl: String?
    let altstoreSourceUrl: String?
    let sidestoreAddUrl: String?
    let altstoreAddUrl: String?
}

private struct LightInboxSnapshot: Codable {
    let counts: LightInboxCounts?
    let todos: LightInboxTodos?
}

private struct LightInboxCounts: Codable {
    let todos: Int?
}

private struct LightInboxTodos: Codable {
    let interactions: [LightInteraction]?
    let proposals: [LightProposal]?
    let approvals: [LightApproval]?
}

private struct LightInteraction: Codable {
    let key: String
    let text: String?
    let target: LightTarget?
}

private struct LightTarget: Codable {
    let session: String?
}

private struct LightProposal: Codable {
    let id: String
    let title: String?
}

private struct LightApproval: Codable {
    let id: String
    let summary: String?
}

struct PendingCertChallenge: Identifiable {
    let id = UUID()
    let profileId: UUID
    let cert: ServerCertificateInfo
}

private enum ProbeResult {
    case reachable
    case untrustedCertificate(ServerCertificateInfo)
    case tlsError(String)
    case unreachable(String)
}

@MainActor
final class ShellStore: NSObject, ObservableObject {
    // MARK: - Multi-Server Vault & Preferences
    @Published var profiles: [ServerProfile] = []
    @Published var activeProfileId: UUID?
    @Published var isLocked = false
    @Published var mode: ShellMode = .remote
    @Published var pendingSessionName: String?
    @Published var reloadNonce = UUID()
    @Published var activeCookies: [HTTPCookie] = []
    @Published var cookiesReady = false
    @Published var serverReachable = true
    @Published var connectionStatusText = "正在建立安全连接…"
    @Published var isSwitchingVPN = false
    @Published var vpnStillActiveWarning: String?
    @Published var unreachableError: String?
    @Published var lastTLSFailedWithoutChallenge = false
    @Published var pendingCertChallenge: PendingCertChallenge?
    @Published var releaseInfo: ShellReleaseInfo?
    @Published var bannerError: String?
    @Published var bannerNotice: String?

    @Published var appearance: AppAppearance {
        didSet {
            UserDefaults.standard.set(appearance.rawValue, forKey: "codeck.appearance")
            reloadNonce = UUID()
        }
    }
    @Published var biometricLockEnabled: Bool {
        didSet { UserDefaults.standard.set(biometricLockEnabled, forKey: "codeck.biometricLock") }
    }
    @Published var localNotificationsEnabled: Bool {
        didSet { UserDefaults.standard.set(localNotificationsEnabled, forKey: "codeck.localNotifications") }
    }

    var profile: ServerProfile? {
        if let activeProfileId, let found = profiles.first(where: { $0.id == activeProfileId }) {
            return found
        }
        return profiles.first
    }

    let tlsDelegate = CodeckTLSDelegate()
    private lazy var urlSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 20
        config.timeoutIntervalForResource = 60
        config.waitsForConnectivity = false
        config.tlsMinimumSupportedProtocolVersion = .TLSv10
        return URLSession(configuration: config, delegate: tlsDelegate, delegateQueue: nil)
    }()

    private enum PendingVPNStep {
        case awaitingConnect(profileId: UUID, config: ServerVPNConfig, beforeSnapshot: VPNSnapshot, attempt: Int, startedAt: Date)
        case launchingConnect(profileId: UUID)
        case awaitingReturn(profileId: UUID, config: ServerVPNConfig, startedAt: Date)
    }

    private var pendingVPNStep: PendingVPNStep?
    private var didEnterBackgroundForVPN = false
    private var lastAutoVPNJumpAt: [UUID: Date] = [:]
    private var lastVPNReturnStartedAt: Date?
    private var activationGeneration: Int = 0
    private var pollTask: Task<Void, Never>?
    private var notifiedKeys: Set<String> = []
    private var hasSeededNotifications = false

    var appVersion: String {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "2.0.0"
    }

    var appBuild: Int {
        Int((Bundle.main.infoDictionary?["CFBundleVersion"] as? String) ?? "1") ?? 1
    }

    var hasAvailableUpdate: Bool {
        guard let rel = releaseInfo, let remote = rel.version, !remote.isEmpty else { return false }
        let cmp = Self.compareVersions(remote, appVersion)
        if cmp > 0 { return true }
        if cmp == 0, let b = rel.build, b > appBuild { return true }
        return false
    }

    var colorSchemeOverride: ColorScheme? {
        switch appearance {
        case .system: return nil
        case .dark: return .dark
        case .light: return .light
        }
    }

    var activeTargetURL: URL? {
        guard let profile else { return nil }
        let base = Self.normalizeBaseURL(profile.baseURL)
        var path = mode.path
        if let session = pendingSessionName, !session.isEmpty,
           let encoded = session.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            path += "?session=\(encoded)"
        }
        return URL(string: base + path)
    }

    override init() {
        let savedAppearance = UserDefaults.standard.string(forKey: "codeck.appearance")
        self.appearance = AppAppearance(rawValue: savedAppearance ?? "") ?? .system
        self.biometricLockEnabled = UserDefaults.standard.bool(forKey: "codeck.biometricLock")
        self.localNotificationsEnabled = UserDefaults.standard.bool(forKey: "codeck.localNotifications")
        super.init()

        UNUserNotificationCenter.current().delegate = self

        let vault = KeychainStore.shared.loadVault()
        self.profiles = vault.profiles
        self.activeProfileId = vault.activeProfile?.id
        if let active = vault.activeProfile {
            configureTLS(for: active)
            if biometricLockEnabled {
                isLocked = true
            } else {
                activateCurrentServer()
            }
        }
    }

    // MARK: - URL & Request Helpers

    static func normalizeBaseURL(_ raw: String) -> String {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.lowercased().hasPrefix("http://") && !trimmed.lowercased().hasPrefix("https://") {
            trimmed = "https://" + trimmed
        }
        while trimmed.hasSuffix("/") { trimmed.removeLast() }
        // Strip accidental /remote.html or /remote suffix so baseURL stays clean
        if trimmed.lowercased().hasSuffix("/remote.html") {
            trimmed = String(trimmed.dropLast("/remote.html".count))
        } else if trimmed.lowercased().hasSuffix("/remote") {
            trimmed = String(trimmed.dropLast("/remote".count))
        }
        return trimmed
    }

    private func configureTLS(for profile: ServerProfile?) {
        if let profile, let url = URL(string: Self.normalizeBaseURL(profile.baseURL)) {
            tlsDelegate.configure(
                host: url.host,
                pinnedSHA256: profile.pinnedCertSHA256,
                allowInsecure: profile.allowInsecureTLS
            )
        } else {
            tlsDelegate.configure(host: nil, pinnedSHA256: nil, allowInsecure: false)
        }
    }

    private func rawRequest(
        path: String,
        method: String = "GET",
        jsonBody: [String: Any]? = nil,
        for targetProfile: ServerProfile
    ) async throws -> (Data, HTTPURLResponse) {
        let base = Self.normalizeBaseURL(targetProfile.baseURL)
        guard let url = URL(string: base + path) else { throw ShellAPIError.invalidURL }
        configureTLS(for: targetProfile)

        var req = URLRequest(url: url)
        req.httpMethod = method
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.setValue("Bearer \(targetProfile.token)", forHTTPHeaderField: "Authorization")
        if let jsonBody {
            req.httpBody = try JSONSerialization.data(withJSONObject: jsonBody)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await urlSession.data(for: req)
        } catch {
            if let cert = tlsDelegate.consumeUntrustedCertificate() {
                throw ShellAPIError.untrustedCertificate(cert)
            }
            throw ShellAPIError.transport(error.localizedDescription)
        }

        guard let http = response as? HTTPURLResponse else {
            throw ShellAPIError.transport("无效的服务器响应")
        }
        if http.statusCode == 401 { throw ShellAPIError.unauthorized }
        if !(200...299).contains(http.statusCode) {
            let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw ShellAPIError.serverError(http.statusCode, msg ?? "请求失败（HTTP \(http.statusCode)）")
        }
        return (data, http)
    }

    // MARK: - Multi-Server Management

    private func persistVault() {
        KeychainStore.shared.saveVault(ServerVault(profiles: profiles, activeId: activeProfileId))
    }

    private func normalizeProfile(_ rawProfile: ServerProfile) -> ServerProfile {
        var cleanedVPN = rawProfile.vpnConfig
        if var vpn = cleanedVPN {
            vpn.label = vpn.label.trimmingCharacters(in: .whitespacesAndNewlines)
            vpn.disconnectURL = VPNHelper.sanitizeLegacyDisconnectURL(vpn.disconnectURL)
            vpn.connectURL = vpn.connectURL.trimmingCharacters(in: .whitespacesAndNewlines)
            vpn.probeURL = vpn.probeURL.trimmingCharacters(in: .whitespacesAndNewlines)
            cleanedVPN = vpn
        }
        return ServerProfile(
            id: rawProfile.id,
            name: rawProfile.name.trimmingCharacters(in: .whitespacesAndNewlines),
            baseURL: Self.normalizeBaseURL(rawProfile.baseURL),
            token: rawProfile.token.trimmingCharacters(in: .whitespacesAndNewlines),
            pinnedCertSHA256: rawProfile.pinnedCertSHA256,
            allowInsecureTLS: rawProfile.allowInsecureTLS,
            vpnConfig: cleanedVPN
        )
    }

    private func upsertProfile(_ normalized: ServerProfile) {
        if let idx = profiles.firstIndex(where: { $0.id == normalized.id }) {
            profiles[idx] = normalized
        } else {
            profiles.append(normalized)
        }
    }

    func saveAndConnectServer(_ rawProfile: ServerProfile, switchToIt: Bool = true) async throws {
        let normalized = normalizeProfile(rawProfile)
        _ = try await rawRequest(path: "/api/sessions", for: normalized)
        upsertProfile(normalized)

        if switchToIt || activeProfileId == nil || activeProfileId == normalized.id {
            activeProfileId = normalized.id
            isLocked = false
            pendingSessionName = nil
            unreachableError = nil
            pendingCertChallenge = nil
            persistVault()
            activateCurrentServer(allowAutoVPN: false)
            showNotice("已连接到「\(normalized.displayName)」")
        } else {
            configureTLS(for: profile)
            persistVault()
            showNotice("已保存服务器「\(normalized.displayName)」")
        }
    }

    /// Saves a server configuration without requiring immediate reachability (useful when configuring
    /// an intranet / Alilang VPN server while currently on a different network).
    func saveServerWithoutProbe(_ rawProfile: ServerProfile, switchToIt: Bool = true) {
        let normalized = normalizeProfile(rawProfile)
        upsertProfile(normalized)

        if switchToIt || activeProfileId == nil || activeProfileId == normalized.id {
            pollTask?.cancel()
            activeProfileId = normalized.id
            isLocked = false
            pendingSessionName = nil
            unreachableError = nil
            pendingCertChallenge = nil
            lastAutoVPNJumpAt[normalized.id] = nil
            persistVault()
            activateCurrentServer(allowAutoVPN: true)
        } else {
            configureTLS(for: profile)
            persistVault()
            showNotice("已保存服务器「\(normalized.displayName)」")
        }
    }

    func trustPendingCertificate(_ challenge: PendingCertChallenge, allowAllUnknown: Bool = false) {
        pendingCertChallenge = nil
        guard let idx = profiles.firstIndex(where: { $0.id == challenge.profileId }) else { return }
        profiles[idx].pinnedCertSHA256 = challenge.cert.sha256
        if allowAllUnknown {
            profiles[idx].allowInsecureTLS = true
        }
        persistVault()
        if activeProfileId == challenge.profileId {
            unreachableError = nil
            Task {
                await urlSession.reset()
                activateCurrentServer(allowAutoVPN: false)
            }
        }
    }

    func enableInsecureTLSForCurrentServer() {
        guard let activeId = activeProfileId,
              let idx = profiles.firstIndex(where: { $0.id == activeId }) else { return }
        profiles[idx].allowInsecureTLS = true
        pendingCertChallenge = nil
        unreachableError = nil
        lastTLSFailedWithoutChallenge = false
        persistVault()
        configureTLS(for: profiles[idx])
        showNotice("已允许「\(profiles[idx].displayName)」的未知证书，正在重新连接…")
        Task {
            await urlSession.reset()
            activateCurrentServer(allowAutoVPN: false)
        }
    }

    func forceOpenWebViewBypassingProbe() {
        guard let active = profile else { return }
        configureTLS(for: active)
        unreachableError = nil
        lastTLSFailedWithoutChallenge = false
        cookiesReady = true
        reloadNonce = UUID()
    }

    func switchCurrentServerToHTTPAndRetry() {
        guard let activeId = activeProfileId,
              let idx = profiles.firstIndex(where: { $0.id == activeId }) else { return }
        let current = profiles[idx].baseURL
        if current.lowercased().hasPrefix("https://") {
            profiles[idx].baseURL = "http://" + current.dropFirst("https://".count)
            persistVault()
            unreachableError = nil
            lastTLSFailedWithoutChallenge = false
            showNotice("已切换为 http:// 并重试连接…")
            Task {
                await urlSession.reset()
                activateCurrentServer(allowAutoVPN: false)
            }
        }
    }

    func reportWebViewUntrustedCertificate(_ cert: ServerCertificateInfo) {
        guard let active = profile else { return }
        if active.allowInsecureTLS { return }
        if pendingCertChallenge?.cert.sha256 == cert.sha256 { return }
        pendingCertChallenge = PendingCertChallenge(profileId: active.id, cert: cert)
    }

    func switchServer(to id: UUID) {
        guard id != activeProfileId,
              let target = profiles.first(where: { $0.id == id }) else { return }
        pollTask?.cancel()
        pendingVPNStep = nil
        didEnterBackgroundForVPN = false
        isSwitchingVPN = false
        vpnStillActiveWarning = nil
        unreachableError = nil
        pendingCertChallenge = nil
        lastAutoVPNJumpAt[target.id] = nil
        activeProfileId = target.id
        pendingSessionName = nil
        notifiedKeys.removeAll()
        hasSeededNotifications = false
        releaseInfo = nil
        persistVault()
        activateCurrentServer(allowAutoVPN: true)
        showNotice("已切换到「\(target.displayName)」")
    }

    func removeServer(id: UUID) {
        let wasActive = (activeProfileId == id)
        profiles.removeAll { $0.id == id }
        lastAutoVPNJumpAt[id] = nil
        if profiles.isEmpty {
            signOutAllServers()
            return
        }
        if wasActive, let fallback = profiles.first {
            pendingVPNStep = nil
            didEnterBackgroundForVPN = false
            isSwitchingVPN = false
            vpnStillActiveWarning = nil
            unreachableError = nil
            pendingCertChallenge = nil
            activeProfileId = fallback.id
            pendingSessionName = nil
            persistVault()
            activateCurrentServer(allowAutoVPN: true)
            showNotice("已切换到「\(fallback.displayName)」")
        } else {
            persistVault()
        }
    }

    func signOutAllServers() {
        pollTask?.cancel()
        pendingVPNStep = nil
        didEnterBackgroundForVPN = false
        isSwitchingVPN = false
        vpnStillActiveWarning = nil
        unreachableError = nil
        pendingCertChallenge = nil
        lastAutoVPNJumpAt.removeAll()
        profiles = []
        activeProfileId = nil
        activeCookies = []
        cookiesReady = false
        releaseInfo = nil
        pendingSessionName = nil
        notifiedKeys.removeAll()
        hasSeededNotifications = false
        configureTLS(for: nil)
        KeychainStore.shared.clearAll()
    }

    // MARK: - Shell Session Bootstrap, VPN Auto-Switch & Mode Switch

    func activateCurrentServer(allowAutoVPN: Bool = true) {
        guard let active = profile else { return }
        pollTask?.cancel()
        configureTLS(for: active)
        activationGeneration += 1
        let gen = activationGeneration
        cookiesReady = false
        activeCookies = []
        isSwitchingVPN = false
        vpnStillActiveWarning = nil
        unreachableError = nil
        lastTLSFailedWithoutChallenge = false
        connectionStatusText = active.activeVPNConfig != nil
            ? "正在检测服务器与 \(active.activeVPNConfig!.displayLabel)…"
            : "正在建立安全连接…"

        Task {
            if let vpn = active.activeVPNConfig {
                let probe = await probeReachability(for: active)
                guard gen == activationGeneration, active.id == activeProfileId else { return }
                switch probe {
                case .reachable:
                    serverReachable = true
                case .untrustedCertificate(let cert):
                    // TCP reached the server -> VPN is already connected! Do NOT jump to VPN; prompt for cert trust.
                    serverReachable = true
                    pendingCertChallenge = PendingCertChallenge(profileId: active.id, cert: cert)
                    return
                case .tlsError(let reason):
                    // TLS handshake failed after TCP connected -> VPN is already connected! Offer allow-unknown-cert.
                    serverReachable = true
                    unreachableError = "已连通内网（\(vpn.displayLabel) 无需重连），但 TLS 证书校验失败：\(reason)"
                    return
                case .unreachable(let reason):
                    serverReachable = false
                    if allowAutoVPN && vpn.autoSwitchOnUnreachable && canAutoJumpVPN(for: active.id) {
                        await launchVPNFlow(for: active, config: vpn, isAutomatic: true)
                        return
                    }
                    unreachableError = "未能连通「\(active.displayName)」（\(reason)），请确认 \(vpn.displayLabel) 已连接。"
                    return
                }
            }
            guard gen == activationGeneration, active.id == activeProfileId else { return }
            connectionStatusText = "正在建立安全连接…"
            await syncCookiesAndLoad(for: active, generation: gen)
            await checkForUpdates(force: false)
            guard gen == activationGeneration, active.id == activeProfileId, !isSwitchingVPN else { return }
            startBackgroundPoll()
        }
    }

    func reloadWebView() {
        guard profile != nil else { return }
        pendingVPNStep = nil
        didEnterBackgroundForVPN = false
        isSwitchingVPN = false
        vpnStillActiveWarning = nil
        unreachableError = nil
        Task {
            if !serverReachable {
                await urlSession.reset()
            }
            activateCurrentServer(allowAutoVPN: false)
        }
    }

    func relaunchDisconnectStep() {
        guard let target = profile, let vpn = target.activeVPNConfig else { return }
        vpnStillActiveWarning = nil
        unreachableError = nil
        Task {
            await launchVPNFlow(for: target, config: vpn, isAutomatic: false, forceDisconnectStep: true, preferManualOpen: true)
        }
    }

    func forceOpenTargetVPNDirectly() {
        guard let target = profile, let vpn = target.activeVPNConfig else { return }
        pollTask?.cancel()
        vpnStillActiveWarning = nil
        unreachableError = nil
        isSwitchingVPN = true
        Task {
            await openConnectVPNURL(for: target, config: vpn)
        }
    }

    func triggerManualVPNSwitch(for targetProfile: ServerProfile? = nil) {
        guard let target = targetProfile ?? profile,
              let vpn = target.activeVPNConfig else { return }
        Task {
            // Always verify first: if the VPN/intranet server is already reachable, skip jumping!
            connectionStatusText = "正在检测 \(vpn.displayLabel) 是否已连接…"
            unreachableError = nil
            let probe = await probeReachability(for: target)
            guard target.id == activeProfileId else { return }
            switch probe {
            case .reachable:
                serverReachable = true
                showNotice("检测到 \(vpn.displayLabel) 已连接，无需重复跳转")
                activateCurrentServer(allowAutoVPN: false)
                return
            case .untrustedCertificate(let cert):
                serverReachable = true
                showNotice("检测到 \(vpn.displayLabel) 已连接，请先允许未知证书")
                pendingCertChallenge = PendingCertChallenge(profileId: target.id, cert: cert)
                return
            case .tlsError(let reason):
                serverReachable = true
                unreachableError = "检测到 \(vpn.displayLabel) 已连接，无需重连；但 TLS 证书校验失败：\(reason)"
                return
            case .unreachable:
                await launchVPNFlow(for: target, config: vpn, isAutomatic: false)
            }
        }
    }

    func toggleMode() {
        pendingSessionName = nil
        unreachableError = nil
        mode = (mode == .remote) ? .terminal : .remote
        reloadNonce = UUID()
    }

    private func canAutoJumpVPN(for profileId: UUID) -> Bool {
        if let last = lastAutoVPNJumpAt[profileId], Date().timeIntervalSince(last) < 30 {
            return false
        }
        return true
    }

    private func probeReachability(for targetProfile: ServerProfile) async -> ProbeResult {
        let customProbe = targetProfile.activeVPNConfig?.trimmedProbeURL ?? ""
        let targetURLString: String
        if !customProbe.isEmpty {
            targetURLString = customProbe
        } else {
            // Use lightweight HEAD / so busy tmux/SQLite servers respond in <50ms (200 or 401 both prove reachability).
            targetURLString = Self.normalizeBaseURL(targetProfile.baseURL) + "/"
        }
        guard let url = URL(string: targetURLString) else {
            return .unreachable("服务器地址无效")
        }
        configureTLS(for: targetProfile)
        _ = tlsDelegate.consumeUntrustedCertificate()
        tlsDelegate.resetChallengeTrace()

        // Create a fresh ephemeral URLSession per probe so stale pre-VPN DNS/socket caches never cause false negatives.
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 5.0
        config.timeoutIntervalForResource = 6.0
        config.waitsForConnectivity = false
        config.tlsMinimumSupportedProtocolVersion = .TLSv10
        let session = URLSession(configuration: config, delegate: tlsDelegate, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        var req = URLRequest(url: url)
        req.httpMethod = "HEAD"
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.timeoutInterval = 5.0
        req.setValue("Bearer \(targetProfile.token)", forHTTPHeaderField: "Authorization")

        do {
            let (_, response) = try await session.data(for: req)
            if response is HTTPURLResponse {
                return .reachable
            }
            return .unreachable("无效响应")
        } catch {
            if let cert = tlsDelegate.consumeUntrustedCertificate() {
                return .untrustedCertificate(cert)
            }
            let ns = error as NSError
            if ns.domain == NSURLErrorDomain && (-1206 ... -1200).contains(ns.code) {
                let challengeTrace = tlsDelegate.lastChallengeSummary()
                let streamCode = (ns.userInfo["_kCFStreamErrorCodeKey"] as? Int)
                    ?? (ns.userInfo[NSUnderlyingErrorKey] as? NSError)?.code
                let sslPart = streamCode.map { ", ssl=\($0)" } ?? ""
                lastTLSFailedWithoutChallenge = (challengeTrace == "none")
                return .tlsError("\(error.localizedDescription)\n（诊断：code=\(ns.code)\(sslPart), challenge=\(challengeTrace)）")
            }
            return .unreachable(error.localizedDescription)
        }
    }

    private func launchVPNFlow(
        for target: ServerProfile,
        config: ServerVPNConfig,
        isAutomatic: Bool,
        forceDisconnectStep: Bool = false,
        preferManualOpen: Bool = false
    ) async {
        pollTask?.cancel()
        if isAutomatic {
            lastAutoVPNJumpAt[target.id] = Date()
        }
        isSwitchingVPN = true
        vpnStillActiveWarning = nil
        unreachableError = nil
        didEnterBackgroundForVPN = false

        let beforeSnapshot = VPNHelper.vpnSnapshot()
        let disconnectRaw = config.trimmedDisconnectURL

        let disconnectURL: URL? = preferManualOpen
            ? VPNHelper.manualOpenURL(for: disconnectRaw)
            : VPNHelper.prepareDisconnectURL(disconnectRaw)

        if !disconnectRaw.isEmpty && (forceDisconnectStep || beforeSnapshot.isActive),
           let disconnectURL {
            if preferManualOpen {
                connectionStatusText = "已打开 Shadowrocket，请手动关闭顶部开关（以及按需连接），再点左上角「◀ Codeck」返回以连接 \(config.displayLabel)…"
                showNotice("请手动关闭旧 VPN 后点左上角返回 Codeck")
            } else if VPNHelper.isShortcutURL(disconnectRaw) {
                connectionStatusText = "正在通过快捷指令关闭旧 VPN，完成后自动连接 \(config.displayLabel)…"
                showNotice("正在通过快捷指令断开旧 VPN…")
            } else {
                connectionStatusText = "正在断开旧 VPN，确认断开后将自动跳转至 \(config.displayLabel)…"
                showNotice("正在断开旧 VPN，随后自动打开 \(config.displayLabel)")
            }
            pendingVPNStep = .awaitingConnect(
                profileId: target.id,
                config: config,
                beforeSnapshot: beforeSnapshot,
                attempt: preferManualOpen ? 2 : 1,
                startedAt: Date()
            )
            let opened = await VPNHelper.openExternalURL(disconnectURL)
            if !opened {
                // Disconnect app unavailable or cancelled: fall back directly to target VPN URL
                pendingVPNStep = nil
                didEnterBackgroundForVPN = false
                await openConnectVPNURL(for: target, config: config)
            }
            return
        }

        await openConnectVPNURL(for: target, config: config)
    }

    private func openConnectVPNURL(for target: ServerProfile, config: ServerVPNConfig) async {
        pollTask?.cancel()
        vpnStillActiveWarning = nil
        guard let connectURL = VPNHelper.parseURL(config.trimmedConnectURL) else {
            isSwitchingVPN = false
            pendingVPNStep = nil
            didEnterBackgroundForVPN = false
            bannerError = "VPN 跳转链接格式无效：\(config.trimmedConnectURL)"
            unreachableError = "VPN 跳转链接格式无效，请在服务器配置中检查。"
            return
        }
        if VPNHelper.isShortcutURL(config.trimmedConnectURL) {
            connectionStatusText = "正在运行快捷指令切换 \(config.displayLabel)，完成后将自动返回 Codeck…"
            showNotice("正在自动切换 \(config.displayLabel)…")
        } else {
            connectionStatusText = "正在打开 \(config.displayLabel)，连好后返回 Codeck 将自动加载…"
            showNotice("未检测到 \(config.displayLabel)，正在跳转连接…")
        }
        didEnterBackgroundForVPN = false
        pendingVPNStep = .awaitingReturn(profileId: target.id, config: config, startedAt: Date())
        let opened = await VPNHelper.openExternalURL(connectURL)
        if !opened {
            isSwitchingVPN = false
            pendingVPNStep = nil
            didEnterBackgroundForVPN = false
            bannerError = "无法打开 \(config.displayLabel)（\(connectURL.scheme ?? connectURL.absoluteString)），请确认手机已安装对应 App。"
            unreachableError = "无法拉起 \(config.displayLabel)，请确认已安装对应 App 或检查链接配置。"
        }
    }

    private func syncCookiesAndLoad(for active: ServerProfile, generation: Int) async {
        let base = Self.normalizeBaseURL(active.baseURL)
        var fetchedCookies: [HTTPCookie] = []
        if let loginURL = URL(string: base + "/api/web-login") {
            do {
                let (_, http) = try await rawRequest(path: "/api/web-login", method: "POST", jsonBody: ["token": active.token], for: active)
                if let fields = http.allHeaderFields as? [String: String] {
                    fetchedCookies = HTTPCookie.cookies(withResponseHeaderFields: fields, for: loginURL)
                }
                serverReachable = true
            } catch ShellAPIError.serverError(404, _) {
                // CODECK_WEB_AUTH=0: no web-login cookie required; localStorage token handles auth.
                serverReachable = true
            } catch ShellAPIError.untrustedCertificate(let cert) {
                guard generation == activationGeneration, active.id == activeProfileId else { return }
                pendingCertChallenge = PendingCertChallenge(profileId: active.id, cert: cert)
                return
            } catch {
                // Still allow WKWebView to attempt load and surface clean inline status if offline.
                serverReachable = false
            }
        }
        guard generation == activationGeneration, active.id == activeProfileId else { return }
        activeCookies = fetchedCookies
        cookiesReady = true
        reloadNonce = UUID()
    }

    // MARK: - Biometrics & Lifecycle

    func unlockWithBiometrics() async {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            isLocked = false
            activateCurrentServer()
            return
        }
        do {
            let ok = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "解锁 Codeck")
            if ok {
                isLocked = false
                activateCurrentServer()
            }
        } catch {
            bannerError = "身份验证未通过，请重试。"
        }
    }

    func handleIncomingURL(_ url: URL) {
        guard url.scheme?.lowercased() == "codeck" else { return }
        let host = (url.host ?? "").lowercased()
        if host == "vpn-connect" || host == "vpn-next" {
            Task { await advancePendingVPNStepIfNeeded(fromURLCallback: true) }
        } else if host == "reload" {
            pendingVPNStep = nil
            didEnterBackgroundForVPN = false
            isSwitchingVPN = false
            vpnStillActiveWarning = nil
            unreachableError = nil
            if let active = profile {
                Task { await reconnectAfterVPNReturn(for: active) }
            }
        }
    }

    func handleScenePhase(_ phase: ScenePhase) {
        guard let active = profile else { return }
        switch phase {
        case .active:
            if !isLocked {
                if pendingVPNStep != nil {
                    Task { await advancePendingVPNStepIfNeeded(fromURLCallback: false) }
                } else if !isSwitchingVPN {
                    if !cookiesReady,
                       unreachableError != nil,
                       let vpn = active.activeVPNConfig,
                       vpn.autoSwitchOnUnreachable,
                       canAutoJumpVPN(for: active.id) {
                        // Returning to Codeck on an offline VPN server -> probe & auto-switch cleanly.
                        activateCurrentServer(allowAutoVPN: true)
                    } else {
                        startBackgroundPoll()
                    }
                }
            }
        case .background:
            if pendingVPNStep != nil {
                didEnterBackgroundForVPN = true
            }
            pollTask?.cancel()
        default:
            break
        }
    }

    private func advancePendingVPNStepIfNeeded(fromURLCallback: Bool) async {
        guard let step = pendingVPNStep else { return }
        switch step {
        case .awaitingConnect(let profileId, let config, let beforeSnapshot, let attempt, let startedAt):
            guard fromURLCallback || didEnterBackgroundForVPN else { return }
            didEnterBackgroundForVPN = false
            pollTask?.cancel()
            guard Date().timeIntervalSince(startedAt) < 120 else {
                pendingVPNStep = nil
                isSwitchingVPN = false
                return
            }
            pendingVPNStep = .launchingConnect(profileId: profileId)
            guard let target = profiles.first(where: { $0.id == profileId }) else {
                pendingVPNStep = nil
                isSwitchingVPN = false
                return
            }

            // Silently verify old VPN teardown (zero network traffic so On-Demand won't re-trigger).
            // Require 2 consecutive confirmed-off checks (250ms apart) to avoid transient flickers.
            // Stage 1 (`disconnect`) waits up to 2.5s; if Shadowrocket was cold and didn't disconnect,
            // automatically escalate to Stage 2 (`close?x-success=codeck://vpn-connect`) while warm!
            connectionStatusText = attempt == 1
                ? "正在确认 Shadowrocket 已完全断开…"
                : "正在二次确认 Shadowrocket 已断开…"
            let maxChecks = (attempt == 1) ? 10 : 18
            var consecutiveOff = 0
            var disconnected = false
            for idx in 0..<maxChecks {
                if idx > 0 {
                    try? await Task.sleep(nanoseconds: 250_000_000)
                }
                guard case .launchingConnect(let currentId) = pendingVPNStep, currentId == profileId else { return }
                if VPNHelper.didDisconnect(before: beforeSnapshot, after: VPNHelper.vpnSnapshot()) {
                    consecutiveOff += 1
                    if consecutiveOff >= 2 {
                        disconnected = true
                        break
                    }
                } else {
                    consecutiveOff = 0
                }
            }
            guard case .launchingConnect(let currentId) = pendingVPNStep, currentId == profileId else { return }

            if !disconnected {
                if attempt == 1,
                   let stage2URL = VPNHelper.secondaryShadowrocketDisconnectURL(for: config.trimmedDisconnectURL) {
                    connectionStatusText = "Shadowrocket 尚未断开，正在自动执行二次断开…"
                    showNotice("正在自动二次断开 Shadowrocket…")
                    didEnterBackgroundForVPN = false
                    pendingVPNStep = .awaitingConnect(
                        profileId: profileId,
                        config: config,
                        beforeSnapshot: beforeSnapshot,
                        attempt: 2,
                        startedAt: Date()
                    )
                    let openedStage2 = await VPNHelper.openExternalURL(stage2URL)
                    if openedStage2 {
                        return
                    }
                }
                pendingVPNStep = nil
                isSwitchingVPN = false
                let msg = "检测到旧 VPN（Shadowrocket）仍未断开，此时直接连接 \(config.displayLabel) 会被拒绝。\n若小火箭开启了「按需连接」，请点下方打开小火箭手动关闭开关及按需连接后返回。"
                vpnStillActiveWarning = msg
                unreachableError = msg
                return
            }

            connectionStatusText = "旧 VPN 已断开，正在跳转至 \(config.displayLabel)…"
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard case .launchingConnect(let stillId) = pendingVPNStep, stillId == profileId else { return }
            await openConnectVPNURL(for: target, config: config)

        case .launchingConnect:
            return

        case .awaitingReturn(let profileId, _, let startedAt):
            guard fromURLCallback || didEnterBackgroundForVPN else { return }
            didEnterBackgroundForVPN = false
            pendingVPNStep = nil
            isSwitchingVPN = false
            vpnStillActiveWarning = nil
            guard Date().timeIntervalSince(startedAt) < 180,
                  profileId == activeProfileId,
                  let active = profile else {
                return
            }
            await reconnectAfterVPNReturn(for: active)
        }
    }

    /// Reconnects smoothly after returning from Alilang / `alivpn` Shortcut. Retries reachability
    /// up to 5 times (~6.0s total) so a brief VPN routing/DNS settle delay never shows a false error.
    private func reconnectAfterVPNReturn(for active: ServerProfile) async {
        if let last = lastVPNReturnStartedAt, Date().timeIntervalSince(last) < 1.5 {
            return
        }
        lastVPNReturnStartedAt = Date()
        pollTask?.cancel()
        activationGeneration += 1
        let gen = activationGeneration
        cookiesReady = false
        activeCookies = []
        unreachableError = nil
        vpnStillActiveWarning = nil
        lastTLSFailedWithoutChallenge = false
        connectionStatusText = "已返回 Codeck，正在连接「\(active.displayName)」…"
        showNotice("已返回 Codeck，正在连接「\(active.displayName)」…")
        await urlSession.reset()

        let delays: [UInt64] = [500_000_000, 1_000_000_000, 1_200_000_000, 1_500_000_000, 1_800_000_000]
        var lastUnreachableReason = "连接超时"
        for (idx, delay) in delays.enumerated() {
            try? await Task.sleep(nanoseconds: delay)
            guard gen == activationGeneration, active.id == activeProfileId else { return }
            if idx > 0 {
                connectionStatusText = "正在等待 VPN 内网就绪（第 \(idx + 1)/\(delays.count) 次检测）…"
            }
            let probe = await probeReachability(for: active)
            guard gen == activationGeneration, active.id == activeProfileId else { return }
            switch probe {
            case .reachable:
                serverReachable = true
                connectionStatusText = "正在建立安全连接…"
                await syncCookiesAndLoad(for: active, generation: gen)
                await checkForUpdates(force: false)
                guard gen == activationGeneration, active.id == activeProfileId, !isSwitchingVPN else { return }
                startBackgroundPoll()
                return
            case .untrustedCertificate(let cert):
                serverReachable = true
                pendingCertChallenge = PendingCertChallenge(profileId: active.id, cert: cert)
                return
            case .tlsError(let reason):
                serverReachable = true
                let label = active.activeVPNConfig?.displayLabel ?? "VPN"
                unreachableError = "已连通内网（\(label) 无需重连），但 TLS 证书校验失败：\(reason)"
                return
            case .unreachable(let reason):
                lastUnreachableReason = reason
            }
        }
        guard gen == activationGeneration, active.id == activeProfileId else { return }
        serverReachable = false
        let label = active.activeVPNConfig?.displayLabel ?? "VPN"
        unreachableError = "未能连通「\(active.displayName)」（\(lastUnreachableReason)），请确认 \(label) 已连接成功。"
    }

    // MARK: - Lightweight Inbox Notifications & Release Check

    func setNotificationsEnabled(_ enabled: Bool) async {
        if enabled {
            let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])) ?? false
            localNotificationsEnabled = granted
            if !granted { bannerError = "请在系统设置中允许 Codeck 发送通知。" }
        } else {
            localNotificationsEnabled = false
        }
    }

    private func startBackgroundPoll() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, !Task.isCancelled, !self.isLocked else { return }
                await self.pollInboxSilently()
                try? await Task.sleep(nanoseconds: 30_000_000_000)
            }
        }
    }

    private func pollInboxSilently() async {
        guard let active = profile else { return }
        do {
            let (data, _) = try await rawRequest(path: "/api/workstation/inbox", for: active)
            serverReachable = true
            guard let snap = try? JSONDecoder().decode(LightInboxSnapshot.self, from: data) else { return }
            notifyNewTodosIfNeeded(snap)
        } catch {
            // Silent poll: never interrupt user browsing
        }
    }

    private func notifyNewTodosIfNeeded(_ snap: LightInboxSnapshot) {
        let interactions = snap.todos?.interactions ?? []
        let proposals = snap.todos?.proposals ?? []
        let approvals = snap.todos?.approvals ?? []

        if !hasSeededNotifications {
            for i in interactions { notifiedKeys.insert("i:\(i.key)") }
            for p in proposals { notifiedKeys.insert("p:\(p.id)") }
            for a in approvals { notifiedKeys.insert("a:\(a.id)") }
            hasSeededNotifications = true
            return
        }
        guard localNotificationsEnabled else { return }

        var fresh: [(body: String, session: String?)] = []
        for i in interactions where !notifiedKeys.contains("i:\(i.key)") {
            notifiedKeys.insert("i:\(i.key)")
            let sess = i.target?.session
            fresh.append(("\(sess ?? "会话")：\(i.text ?? "等待处理")", sess))
        }
        for p in proposals where !notifiedKeys.contains("p:\(p.id)") {
            notifiedKeys.insert("p:\(p.id)")
            fresh.append(("新提议：\(p.title ?? "待批准任务")", nil))
        }
        for a in approvals where !notifiedKeys.contains("a:\(a.id)") {
            notifiedKeys.insert("a:\(a.id)")
            fresh.append(("风控审批：\(a.summary ?? "待审批")", nil))
        }
        guard let first = fresh.first else { return }

        let content = UNMutableNotificationContent()
        let total = snap.counts?.todos ?? fresh.count
        content.title = "Codeck Inbox（\(total) 项待处理）"
        content.body = first.body
        content.sound = .default
        if let session = first.session {
            content.userInfo = ["session": session]
        }
        let req = UNNotificationRequest(identifier: "codeck-\(UUID().uuidString)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }

    func checkForUpdates(force: Bool) async {
        guard let active = profile else { return }
        do {
            let suffix = force ? "?refresh=1" : ""
            let (data, _) = try await rawRequest(path: "/api/mobile/release\(suffix)", for: active)
            releaseInfo = try JSONDecoder().decode(ShellReleaseInfo.self, from: data)
        } catch {
            if force { bannerError = "检查更新失败：\(error.localizedDescription)" }
        }
    }

    func showNotice(_ text: String) {
        bannerNotice = text
        Task {
            try? await Task.sleep(nanoseconds: 2_600_000_000)
            if bannerNotice == text { bannerNotice = nil }
        }
    }

    static func compareVersions(_ a: String, _ b: String) -> Int {
        let pa = a.replacingOccurrences(of: "v", with: "", options: .caseInsensitive).split(separator: ".").map { Int($0) ?? 0 }
        let pb = b.replacingOccurrences(of: "v", with: "", options: .caseInsensitive).split(separator: ".").map { Int($0) ?? 0 }
        let count = max(pa.count, pb.count, 3)
        for i in 0..<count {
            let da = i < pa.count ? pa[i] : 0
            let db = i < pb.count ? pb[i] : 0
            if da != db { return da > db ? 1 : -1 }
        }
        return 0
    }
}

extension ShellStore: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let session = response.notification.request.content.userInfo["session"] as? String
        Task { @MainActor [weak self] in
            guard let self else { return }
            if let session, !session.isEmpty {
                self.mode = .remote
                self.pendingSessionName = session
                self.reloadNonce = UUID()
            }
        }
        completionHandler()
    }
}
