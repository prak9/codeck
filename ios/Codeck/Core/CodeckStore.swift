import Foundation
import SwiftUI
import LocalAuthentication
import UserNotifications

enum RootTab: Hashable {
    case inbox
    case sessions
    case workstation
    case settings
}

@MainActor
final class CodeckStore: ObservableObject {
    // MARK: - Auth & App Preferences
    @Published var profile: ServerProfile?
    @Published var isLocked = false
    @Published var selectedTab: RootTab = .inbox
    @Published var appearance: AppAppearance {
        didSet { UserDefaults.standard.set(appearance.rawValue, forKey: "codeck.appearance") }
    }
    @Published var biometricLockEnabled: Bool {
        didSet { UserDefaults.standard.set(biometricLockEnabled, forKey: "codeck.biometricLock") }
    }
    @Published var localNotificationsEnabled: Bool {
        didSet { UserDefaults.standard.set(localNotificationsEnabled, forKey: "codeck.localNotifications") }
    }

    // MARK: - Live State
    @Published var connectionState: AgentSocketClient.ConnectionState = .disconnected
    @Published var sessions: [CodeckSession] = []
    @Published var inbox: InboxSnapshot?
    @Published var workstationOverview: WorkstationOverview?
    @Published var automations: [AutomationRule] = []
    @Published var pages: [PublishedPage] = []
    @Published var releaseInfo: MobileReleaseInfo?
    @Published var isRefreshingInbox = false
    @Published var isRefreshingSessions = false
    @Published var isRefreshingWorkstation = false
    @Published var bannerError: String?
    @Published var bannerNotice: String?

    // MARK: - Navigation Jump
    @Published var activeSessionName: String?

    // MARK: - Active Chat
    @Published var activeThread: ThreadPayload?
    @Published var isLoadingThread = false
    @Published var isSendingMessage = false

    let api = CodeckAPI()
    lazy var socket = AgentSocketClient(tlsDelegate: api.tlsDelegate)

    private var pollTask: Task<Void, Never>?
    private var notifiedTodoKeys: Set<String> = []
    private var hasSeededNotifiedTodos = false

    var appVersion: String {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "1.0.0"
    }

    var appBuild: Int {
        Int((Bundle.main.infoDictionary?["CFBundleVersion"] as? String) ?? "1") ?? 1
    }

    var hasAvailableUpdate: Bool {
        guard let rel = releaseInfo, let remoteVersion = rel.version, !remoteVersion.isEmpty else { return false }
        let cmp = Self.compareVersions(remoteVersion, appVersion)
        if cmp > 0 { return true }
        if cmp == 0, let remoteBuild = rel.build, remoteBuild > appBuild { return true }
        return false
    }

    var colorSchemeOverride: ColorScheme? {
        switch appearance {
        case .system: return nil
        case .dark: return .dark
        case .light: return .light
        }
    }

    init() {
        let savedAppearance = UserDefaults.standard.string(forKey: "codeck.appearance")
        self.appearance = AppAppearance(rawValue: savedAppearance ?? "") ?? .system
        self.biometricLockEnabled = UserDefaults.standard.bool(forKey: "codeck.biometricLock")
        self.localNotificationsEnabled = UserDefaults.standard.bool(forKey: "codeck.localNotifications")

        bindSocketCallbacks()

        if let saved = KeychainStore.shared.loadProfile() {
            self.profile = saved
            api.configure(profile: saved)
            if biometricLockEnabled {
                isLocked = true
            } else {
                startConnectedServices()
            }
        }
    }

    private func bindSocketCallbacks() {
        socket.onStateChange = { [weak self] state in
            self?.connectionState = state
        }
        socket.onSessionsSnapshot = { [weak self] list in
            self?.sessions = list
        }
        socket.onThreadSnapshot = { [weak self] payload in
            guard let self else { return }
            if let current = self.activeThread, current.id == payload.id {
                self.activeThread = payload
            }
        }
        socket.onLiveEvent = { [weak self] _, method, _ in
            if method == "turn/completed" {
                Task { [weak self] in await self?.refreshInbox() }
            }
        }
    }

    // MARK: - Auth & Biometrics

    func connectWithProfile(_ newProfile: ServerProfile) async throws {
        let normalized = ServerProfile(
            baseURL: api.normalizeBaseURL(newProfile.baseURL),
            token: newProfile.token.trimmingCharacters(in: .whitespacesAndNewlines),
            pinnedCertSHA256: newProfile.pinnedCertSHA256
        )
        let fetched = try await api.verifyConnection(profile: normalized)
        KeychainStore.shared.saveProfile(normalized)
        profile = normalized
        api.configure(profile: normalized)
        sessions = fetched
        isLocked = false
        startConnectedServices()
    }

    func signOut() {
        pollTask?.cancel()
        socket.disconnect()
        KeychainStore.shared.clearProfile()
        profile = nil
        api.configure(profile: nil)
        sessions = []
        inbox = nil
        activeThread = nil
        activeSessionName = nil
        workstationOverview = nil
        automations = []
        pages = []
        releaseInfo = nil
        notifiedTodoKeys.removeAll()
        hasSeededNotifiedTodos = false
    }

    func unlockWithBiometrics() async {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            isLocked = false
            startConnectedServices()
            return
        }
        do {
            let ok = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "解锁 Codeck")
            if ok {
                isLocked = false
                startConnectedServices()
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
                startConnectedServices()
            }
        case .background:
            pollTask?.cancel()
        default:
            break
        }
    }

    func startConnectedServices(forceReconnect: Bool = false) {
        guard let profile else { return }
        if forceReconnect || (connectionState != .connected && connectionState != .connecting) {
            socket.connect(profile: profile)
        }
        Task {
            await refreshAll()
            await checkForUpdates(force: false)
        }
        startPolling()
    }

    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 20_000_000_000)
                guard let self, !Task.isCancelled, self.profile != nil, !self.isLocked else { return }
                await self.refreshInbox(silent: true)
            }
        }
    }

    // MARK: - Refresh

    func refreshAll() async {
        await withTaskGroup(of: Void.self) { group in
            group.addTask { await self.refreshSessions() }
            group.addTask { await self.refreshInbox() }
            group.addTask { await self.refreshWorkstation() }
        }
    }

    func refreshSessions() async {
        guard profile != nil else { return }
        isRefreshingSessions = true
        defer { isRefreshingSessions = false }
        do {
            sessions = try await api.listSessions()
        } catch {
            bannerError = error.localizedDescription
        }
    }

    func refreshInbox(silent: Bool = false) async {
        guard profile != nil else { return }
        if !silent { isRefreshingInbox = true }
        defer { if !silent { isRefreshingInbox = false } }
        do {
            let snap = try await api.fetchInbox()
            inbox = snap
            notifyNewTodosIfNeeded(snap)
        } catch {
            if !silent { bannerError = error.localizedDescription }
        }
    }

    func refreshWorkstation() async {
        guard profile != nil else { return }
        isRefreshingWorkstation = true
        defer { isRefreshingWorkstation = false }
        do {
            async let overview = api.fetchWorkstationOverview()
            async let rules = api.fetchAutomations()
            async let pageList = api.fetchPages()
            workstationOverview = try await overview
            automations = try await rules
            pages = try await pageList
        } catch {
            bannerError = error.localizedDescription
        }
    }

    func checkForUpdates(force: Bool) async {
        guard profile != nil else { return }
        do {
            releaseInfo = try await api.fetchMobileRelease(force: force)
        } catch {
            if force { bannerError = "检查更新失败：\(error.localizedDescription)" }
        }
    }

    // MARK: - Notifications

    func setNotificationsEnabled(_ enabled: Bool) async {
        if enabled {
            let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])) ?? false
            localNotificationsEnabled = granted
            if !granted { bannerError = "请在系统设置中允许 Codeck 发送通知。" }
        } else {
            localNotificationsEnabled = false
        }
    }

    private func notifyNewTodosIfNeeded(_ snap: InboxSnapshot) {
        if !hasSeededNotifiedTodos {
            for item in snap.todos.interactions { notifiedTodoKeys.insert("i:\(item.key)") }
            for item in snap.todos.proposals { notifiedTodoKeys.insert("p:\(item.id)") }
            for item in snap.todos.approvals { notifiedTodoKeys.insert("a:\(item.id)") }
            hasSeededNotifiedTodos = true
            return
        }
        guard localNotificationsEnabled else { return }
        var freshTitles: [String] = []
        for item in snap.todos.interactions where !notifiedTodoKeys.contains("i:\(item.key)") {
            notifiedTodoKeys.insert("i:\(item.key)")
            freshTitles.append("\(item.target.session)：\(item.text)")
        }
        for item in snap.todos.proposals where !notifiedTodoKeys.contains("p:\(item.id)") {
            notifiedTodoKeys.insert("p:\(item.id)")
            freshTitles.append("新提议：\(item.title)")
        }
        for item in snap.todos.approvals where !notifiedTodoKeys.contains("a:\(item.id)") {
            notifiedTodoKeys.insert("a:\(item.id)")
            freshTitles.append("风控审批：\(item.summary)")
        }
        guard !freshTitles.isEmpty else { return }
        let content = UNMutableNotificationContent()
        content.title = "Codeck Inbox（\(snap.counts.todos) 项待处理）"
        content.body = freshTitles.first ?? "有新的待决事项"
        content.sound = .default
        let req = UNNotificationRequest(identifier: "codeck-inbox-\(UUID().uuidString)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }

    // MARK: - Chat Operations

    func openSessionInChat(name: String) {
        activeSessionName = name
        selectedTab = .sessions
    }

    func loadThread(for session: CodeckSession) async {
        guard let kind = session.agent?.kind, let threadId = session.agent?.id, !threadId.isEmpty else {
            activeThread = ThreadPayload(
                id: "tmux:\(session.name)",
                provider: session.agent?.kind ?? "shell",
                turns: [],
                truncated: false,
                historyCursor: nil,
                oldestTurnId: nil,
                livePaneOutput: session.agent?.liveOutput ?? session.liveOutput,
                historyLoading: false,
                historyError: nil
            )
            return
        }
        isLoadingThread = true
        defer { isLoadingThread = false }
        do {
            let result = try await socket.sendRPC(type: "openThread", payload: [
                "provider": kind,
                "threadId": threadId,
                "tmuxSession": session.name,
                "readOnly": true,
            ])
            if let threadDict = result["thread"] as? [String: Any] {
                activeThread = ThreadParser.parseThread(threadDict, fallbackProvider: kind)
            }
        } catch {
            bannerError = error.localizedDescription
        }
    }

    func sendMessage(to session: CodeckSession, text: String) async throws {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard let kind = session.agent?.kind, let threadId = session.agent?.id, !threadId.isEmpty else {
            throw CodeckAPIError.serverError(409, "当前会话尚未就绪或为 Shell 会话，请点右上角打开终端操作。")
        }
        isSendingMessage = true
        defer { isSendingMessage = false }
        let commandId = "ios-\(UUID().uuidString.lowercased())"
        _ = try await socket.sendRPC(type: "sendSessionMessage", payload: [
            "provider": kind,
            "threadId": threadId,
            "tmuxSession": session.name,
            "text": trimmed,
            "commandId": commandId,
        ])
        await loadThread(for: session)
    }

    func interrupt(session: CodeckSession) async {
        guard let kind = session.agent?.kind, let threadId = session.agent?.id, !threadId.isEmpty else { return }
        do {
            _ = try await socket.sendRPC(type: "interruptSession", payload: [
                "provider": kind,
                "threadId": threadId,
                "tmuxSession": session.name,
                "commandId": "ios-stop-\(UUID().uuidString.lowercased())",
            ])
            showNotice("已发送停止信号。")
            await refreshSessions()
        } catch {
            bannerError = error.localizedDescription
        }
    }

    func showNotice(_ text: String) {
        bannerNotice = text
        Task {
            try? await Task.sleep(nanoseconds: 2_800_000_000)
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
