import Foundation
import SwiftUI
import LocalAuthentication
import UserNotifications

enum ShellMode: String, CaseIterable, Identifiable {
    case remote
    case terminal

    var id: String { rawValue }
    var path: String { self == .remote ? "/remote" : "/" }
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
        return URLSession(configuration: config, delegate: tlsDelegate, delegateQueue: nil)
    }()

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
        // Strip accidental /remote suffix so baseURL stays clean
        if trimmed.lowercased().hasSuffix("/remote") {
            trimmed = String(trimmed.dropLast("/remote".count))
        }
        return trimmed
    }

    private func configureTLS(for profile: ServerProfile?) {
        if let profile, let url = URL(string: Self.normalizeBaseURL(profile.baseURL)) {
            tlsDelegate.configure(host: url.host, pinnedSHA256: profile.pinnedCertSHA256)
        } else {
            tlsDelegate.configure(host: nil, pinnedSHA256: nil)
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

    func saveAndConnectServer(_ rawProfile: ServerProfile, switchToIt: Bool = true) async throws {
        let normalized = ServerProfile(
            id: rawProfile.id,
            name: rawProfile.name.trimmingCharacters(in: .whitespacesAndNewlines),
            baseURL: Self.normalizeBaseURL(rawProfile.baseURL),
            token: rawProfile.token.trimmingCharacters(in: .whitespacesAndNewlines),
            pinnedCertSHA256: rawProfile.pinnedCertSHA256
        )
        _ = try await rawRequest(path: "/api/sessions", for: normalized)

        if let idx = profiles.firstIndex(where: { $0.id == normalized.id }) {
            profiles[idx] = normalized
        } else {
            profiles.append(normalized)
        }

        if switchToIt || activeProfileId == nil || activeProfileId == normalized.id {
            activeProfileId = normalized.id
            isLocked = false
            pendingSessionName = nil
            persistVault()
            activateCurrentServer()
            showNotice("已连接到「\(normalized.displayName)」")
        } else {
            configureTLS(for: profile)
            persistVault()
            showNotice("已保存服务器「\(normalized.displayName)」")
        }
    }

    func switchServer(to id: UUID) {
        guard id != activeProfileId,
              let target = profiles.first(where: { $0.id == id }) else { return }
        pollTask?.cancel()
        activeProfileId = target.id
        pendingSessionName = nil
        notifiedKeys.removeAll()
        hasSeededNotifications = false
        releaseInfo = nil
        persistVault()
        activateCurrentServer()
        showNotice("已切换到「\(target.displayName)」")
    }

    func removeServer(id: UUID) {
        let wasActive = (activeProfileId == id)
        profiles.removeAll { $0.id == id }
        if profiles.isEmpty {
            signOutAllServers()
            return
        }
        if wasActive, let fallback = profiles.first {
            activeProfileId = fallback.id
            pendingSessionName = nil
            persistVault()
            activateCurrentServer()
            showNotice("已切换到「\(fallback.displayName)」")
        } else {
            persistVault()
        }
    }

    func signOutAllServers() {
        pollTask?.cancel()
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

    // MARK: - Shell Session Bootstrap & Mode Switch

    func activateCurrentServer() {
        guard let active = profile else { return }
        configureTLS(for: active)
        cookiesReady = false
        activeCookies = []
        Task {
            await syncCookiesAndLoad(for: active)
            await checkForUpdates(force: false)
        }
        startBackgroundPoll()
    }

    func reloadWebView() {
        guard let active = profile else { return }
        Task {
            await syncCookiesAndLoad(for: active)
        }
    }

    func toggleMode() {
        pendingSessionName = nil
        mode = (mode == .remote) ? .terminal : .remote
        reloadNonce = UUID()
    }

    private func syncCookiesAndLoad(for active: ServerProfile) async {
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
            } catch {
                // Still allow WKWebView to attempt load and surface clean inline status if offline.
                serverReachable = false
            }
        }
        guard active.id == activeProfileId else { return }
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

    func handleScenePhase(_ phase: ScenePhase) {
        guard profile != nil else { return }
        switch phase {
        case .active:
            if !isLocked {
                startBackgroundPoll()
            }
        case .background:
            pollTask?.cancel()
        default:
            break
        }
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
