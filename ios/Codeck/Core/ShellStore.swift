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
        case awaitingShadowrocketDisconnect(profileId: UUID, config: ServerVPNConfig, startedAt: Date)
        case verifyingShadowrocketDisconnect(profileId: UUID)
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
            ? "正在检测 VPN 状态与「\(active.displayName)」…"
            : "正在建立安全连接…"

        Task {
            if let vpn = active.activeVPNConfig {
                await runFixedVPNCheckFlow(
                    for: active,
                    config: vpn,
                    generation: gen,
                    allowAutoSwitch: allowAutoVPN && vpn.autoSwitchOnUnreachable && canAutoJumpVPN(for: active.id),
                    isAutomatic: true
                )
                return
            }
            guard gen == activationGeneration, active.id == activeProfileId else { return }
            connectionStatusText = "正在建立安全连接…"
            await syncCookiesAndLoad(for: active, generation: gen)
            await checkForUpdates(force: false)
            guard gen == activationGeneration, active.id == activeProfileId, !isSwitchingVPN else { return }
            startBackgroundPoll()
        }
    }

    /// Fixed 2-step VPN pipeline:
    /// Step 1: Check whether Shadowrocket VPN is connected (`127.0.0.1` loopback proxy); ONLY if connected, disconnect it once.
    /// Step 2: Check whether Alilang VPN / target server is already reachable; ONLY if NOT connected, continue to `connectURL` (`alivpn`).
    private func runFixedVPNCheckFlow(
        for active: ServerProfile,
        config: ServerVPNConfig,
        generation gen: Int,
        allowAutoSwitch: Bool,
        isAutomatic: Bool
    ) async {
        // Step 1: Check if Shadowrocket VPN is currently connected.
        let disconnectRaw = config.trimmedDisconnectURL
        if allowAutoSwitch,
           !disconnectRaw.isEmpty,
           VPNHelper.isShadowrocketConnected(),
           let disconnectURL = VPNHelper.prepareDisconnectURL(disconnectRaw) {
            if isAutomatic {
                lastAutoVPNJumpAt[active.id] = Date()
            }
            await launchShadowrocketDisconnectOnce(for: active, config: config, url: disconnectURL, preferManualOpen: false)
            return
        }

        // Step 2: Shadowrocket is NOT connected -> check if Alilang VPN / intranet server is already connected.
        await runStep2CheckAlivpnAndProceed(
            for: active,
            config: config,
            generation: gen,
            allowLaunchConnect: allowAutoSwitch,
            isAutomatic: isAutomatic
        )
    }

    private func runStep2CheckAlivpnAndProceed(
        for active: ServerProfile,
        config: ServerVPNConfig,
        generation gen: Int,
        allowLaunchConnect: Bool,
        isAutomatic: Bool
    ) async {
        guard gen == activationGeneration, active.id == activeProfileId else { return }
        connectionStatusText = "正在检测 \(config.displayLabel) 是否已连接…"
        let probe = await probeReachability(for: active)
        guard gen == activationGeneration, active.id == activeProfileId else { return }

        switch probe {
        case .reachable:
            serverReachable = true
            isSwitchingVPN = false
            connectionStatusText = "已连通 \(config.displayLabel)，正在加载…"
            await syncCookiesAndLoad(for: active, generation: gen)
            await checkForUpdates(force: false)
            guard gen == activationGeneration, active.id == activeProfileId, !isSwitchingVPN else { return }
            startBackgroundPoll()
        case .untrustedCertificate(let cert):
            serverReachable = true
            isSwitchingVPN = false
            pendingCertChallenge = PendingCertChallenge(profileId: active.id, cert: cert)
        case .tlsError(let reason):
            serverReachable = true
            isSwitchingVPN = false
            unreachableError = "已连通内网（\(config.displayLabel) 无需重连），但 TLS 证书校验失败：\(reason)"
        case .unreachable(let reason):
            serverReachable = false
            if allowLaunchConnect {
                if isAutomatic {
                    lastAutoVPNJumpAt[active.id] = Date()
                }
                await openConnectVPNURL(for: active, config: config)
            } else {
                isSwitchingVPN = false
                unreachableError = "未能连通「\(active.displayName)」（\(reason)），请确认 \(config.displayLabel) 已连接。\n（\(VPNHelper.diagnosticSummary())）"
            }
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
        guard let manualURL = VPNHelper.manualOpenURL(for: vpn.trimmedDisconnectURL) ?? URL(string: "shadowrocket://open") else {
            return
        }
        Task {
            await launchShadowrocketDisconnectOnce(for: target, config: vpn, url: manualURL, preferManualOpen: true)
        }
    }

    func forceOpenTargetVPNDirectly() {
        guard let target = profile, let vpn = target.activeVPNConfig else { return }
        pollTask?.cancel()
        vpnStillActiveWarning = nil
        unreachableError = nil
        isSwitchingVPN = true
        activationGeneration += 1
        let gen = activationGeneration
        Task {
            await runStep2CheckAlivpnAndProceed(
                for: target,
                config: vpn,
                generation: gen,
                allowLaunchConnect: true,
                isAutomatic: false
            )
        }
    }

    func triggerManualVPNSwitch(for targetProfile: ServerProfile? = nil) {
        guard let target = targetProfile ?? profile,
              let vpn = target.activeVPNConfig else { return }
        pollTask?.cancel()
        activationGeneration += 1
        let gen = activationGeneration
        unreachableError = nil
        vpnStillActiveWarning = nil
        Task {
            await runFixedVPNCheckFlow(
                for: target,
                config: vpn,
                generation: gen,
                allowAutoSwitch: true,
                isAutomatic: false
            )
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

    private func launchShadowrocketDisconnectOnce(
        for target: ServerProfile,
        config: ServerVPNConfig,
        url disconnectURL: URL,
        preferManualOpen: Bool
    ) async {
        pollTask?.cancel()
        isSwitchingVPN = true
        vpnStillActiveWarning = nil
        unreachableError = nil
        didEnterBackgroundForVPN = false

        if preferManualOpen {
            connectionStatusText = "已打开 Shadowrocket，请手动关闭顶部开关（以及按需连接），再点左上角「◀ Codeck」返回以继续…"
            showNotice("请手动关闭 Shadowrocket 后点左上角返回 Codeck")
        } else if VPNHelper.isShortcutURL(disconnectURL.absoluteString) {
            connectionStatusText = "检测到 Shadowrocket 已连接，正在通过快捷指令关闭…"
            showNotice("检测到小火箭已连接，正在断开…")
        } else {
            connectionStatusText = "检测到 Shadowrocket 已连接，正在断开后检测 \(config.displayLabel)…"
            showNotice("检测到 Shadowrocket 已连接，正在关闭…")
        }
        pendingVPNStep = .awaitingShadowrocketDisconnect(
            profileId: target.id,
            config: config,
            startedAt: Date()
        )
        let opened = await VPNHelper.openExternalURL(disconnectURL)
        if !opened {
            pendingVPNStep = nil
            didEnterBackgroundForVPN = false
            activationGeneration += 1
            let gen = activationGeneration
            await runStep2CheckAlivpnAndProceed(
                for: target,
                config: config,
                generation: gen,
                allowLaunchConnect: true,
                isAutomatic: false
            )
        }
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
        case .awaitingShadowrocketDisconnect(let profileId, let config, let startedAt):
            guard fromURLCallback || didEnterBackgroundForVPN else { return }
            didEnterBackgroundForVPN = false
            pollTask?.cancel()
            guard Date().timeIntervalSince(startedAt) < 120 else {
                pendingVPNStep = nil
                isSwitchingVPN = false
                return
            }
            pendingVPNStep = .verifyingShadowrocketDisconnect(profileId: profileId)
            guard let target = profiles.first(where: { $0.id == profileId }) else {
                pendingVPNStep = nil
                isSwitchingVPN = false
                return
            }

            // Wait silently (no network requests!) up to 4.5s for Shadowrocket's 127.0.0.1 proxy to disappear.
            // Never fire a second Shadowrocket URL command automatically (re-sending can toggle it back ON!).
            connectionStatusText = "正在确认 Shadowrocket 已完全断开…"
            var consecutiveOff = 0
            var disconnected = false
            for idx in 0..<18 {
                if idx > 0 {
                    try? await Task.sleep(nanoseconds: 250_000_000)
                }
                guard case .verifyingShadowrocketDisconnect(let currentId) = pendingVPNStep, currentId == profileId else { return }
                if !VPNHelper.isShadowrocketConnected() {
                    consecutiveOff += 1
                    if consecutiveOff >= 2 {
                        disconnected = true
                        break
                    }
                } else {
                    consecutiveOff = 0
                }
            }
            guard case .verifyingShadowrocketDisconnect(let currentId) = pendingVPNStep, currentId == profileId else { return }
            pendingVPNStep = nil

            if !disconnected {
                isSwitchingVPN = false
                let msg = "检测到 Shadowrocket 仍处于连接状态，为防止阿里 VPN 拒绝或反向开关，已暂停自动跳转。\n请点下方打开 Shadowrocket 手动关闭开关（以及按需连接）后返回。\n（\(VPNHelper.diagnosticSummary())）"
                vpnStillActiveWarning = msg
                unreachableError = msg
                return
            }

            // Step 1 complete (Shadowrocket verified OFF). Now run Step 2: check if Alilang VPN is already connected.
            connectionStatusText = "Shadowrocket 已断开，正在检测 \(config.displayLabel)…"
            try? await Task.sleep(nanoseconds: 450_000_000)
            guard target.id == activeProfileId else { return }
            activationGeneration += 1
            let gen = activationGeneration
            await runStep2CheckAlivpnAndProceed(
                for: target,
                config: config,
                generation: gen,
                allowLaunchConnect: true,
                isAutomatic: false
            )

        case .verifyingShadowrocketDisconnect:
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
