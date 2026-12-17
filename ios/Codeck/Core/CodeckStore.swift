import Foundation
import SwiftUI
import LocalAuthentication
import UserNotifications

enum RootTab: Hashable {
    case sessions
    case inbox
    case workstation
    case settings
}

enum SessionListEntry: Identifiable {
    case folder(prefix: String, sessions: [CodeckSession])
    case session(CodeckSession)

    var id: String {
        switch self {
        case .folder(let prefix, _): return "folder:\(prefix)"
        case .session(let s): return "session:\(s.id)"
        }
    }
}

struct PrefixSuggestion: Identifiable, Equatable {
    var id: String { prefix }
    let prefix: String
    let count: Int
}

@MainActor
final class CodeckStore: ObservableObject {
    static let progressPrompt = "请用自己的话简述我的目标和要解决的问题。回答前先只读核对最新工作记录（如日志或结果文件），无法核实时注明上次核实时间。说明做到哪一步、有何新结果或卡点，以及下一步怎么做、怎么验证。只汇报，保持当前执行状态。"
    static let continuePrompt = "确认，请按当前目标、授权和预算自主推进。阶段汇报后直接继续，不反复请示；关键进展用 Codeck Skill 更新本会话便签；仅在完成、预算耗尽、我要求停止或确需我决策时停下，并总结结果与下一步。"

    // MARK: - Multi-Server Profiles & Preferences
    @Published var profiles: [ServerProfile] = []
    @Published var activeProfileId: UUID?
    @Published var isLocked = false
    @Published var selectedTab: RootTab = .sessions
    @Published var sessionPrefs = SessionOrganizationPrefs()

    @Published var appearance: AppAppearance {
        didSet { UserDefaults.standard.set(appearance.rawValue, forKey: "codeck.appearance") }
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

    // MARK: - Per-Session Chat State
    @Published var threadsBySession: [String: ThreadPayload] = [:]
    @Published var loadingSessions: Set<String> = []
    @Published var loadingHistorySessions: Set<String> = []
    @Published var threadErrorsBySession: [String: String] = [:]
    @Published var isSendingMessage = false
    var visibleChatSessionName: String?

    let api = CodeckAPI()
    lazy var socket = AgentSocketClient(tlsDelegate: api.tlsDelegate)

    private var pollTask: Task<Void, Never>?
    private var notifiedTodoKeys: Set<String> = []
    private var hasSeededNotifiedTodos = false

    var appVersion: String {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "1.0.1"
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

        let vault = KeychainStore.shared.loadVault()
        self.profiles = vault.profiles
        self.activeProfileId = vault.activeProfile?.id
        if let active = vault.activeProfile {
            self.sessionPrefs = KeychainStore.shared.loadSessionPrefs(for: active.id)
            api.configure(profile: active)
            if biometricLockEnabled {
                isLocked = true
            } else {
                startConnectedServices()
            }
        }
    }

    private func bindSocketCallbacks() {
        socket.onStateChange = { [weak self] state in
            guard let self else { return }
            let previous = self.connectionState
            self.connectionState = state
            if state == .connected && previous != .connected,
               let openName = self.visibleChatSessionName {
                Task { [weak self] in
                    await self?.reloadThreadIfPresent(sessionName: openName)
                }
            }
        }
        socket.onSessionsSnapshot = { [weak self] list in
            self?.sessions = list
        }
        socket.onThreadSnapshot = { [weak self] payload, targetSession in
            guard let self else { return }
            let resolvedName: String?
            if let targetSession, !targetSession.isEmpty {
                resolvedName = targetSession
            } else if let matched = self.sessions.first(where: { $0.agent?.id == payload.id }) {
                resolvedName = matched.name
            } else {
                resolvedName = self.visibleChatSessionName
            }
            guard let name = resolvedName else { return }
            // Preserve earlier loaded history turns if user loaded older pages
            if let existing = self.threadsBySession[name],
               existing.id == payload.id,
               let firstIncomingId = payload.turns.first?.id,
               let splitIdx = existing.turns.firstIndex(where: { $0.id == firstIncomingId }),
               splitIdx > 0 {
                let olderPrefix = Array(existing.turns[..<splitIdx])
                let merged = ThreadPayload(
                    id: payload.id,
                    provider: payload.provider,
                    turns: olderPrefix + payload.turns,
                    truncated: existing.truncated,
                    historyCursor: existing.historyCursor,
                    oldestTurnId: existing.oldestTurnId,
                    livePaneOutput: payload.livePaneOutput,
                    historyLoading: payload.historyLoading,
                    historyError: payload.historyError
                )
                self.threadsBySession[name] = merged
            } else {
                self.threadsBySession[name] = payload
            }
            self.threadErrorsBySession[name] = nil
        }
        socket.onLiveEvent = { [weak self] _, method, _ in
            if method == "turn/completed" {
                Task { [weak self] in await self?.refreshInbox(silent: true) }
            }
        }
    }

    // MARK: - Multi-Server Management

    private func persistVault() {
        KeychainStore.shared.saveVault(ServerVault(profiles: profiles, activeId: activeProfileId))
    }

    private func resetLiveStateForServerSwitch() {
        pollTask?.cancel()
        socket.disconnect()
        sessions = []
        inbox = nil
        threadsBySession = [:]
        loadingSessions = []
        loadingHistorySessions = []
        threadErrorsBySession = [:]
        visibleChatSessionName = nil
        activeSessionName = nil
        workstationOverview = nil
        automations = []
        pages = []
        releaseInfo = nil
        notifiedTodoKeys.removeAll()
        hasSeededNotifiedTodos = false
    }

    func saveAndConnectServer(_ rawProfile: ServerProfile, switchToIt: Bool = true) async throws {
        let normalizedBase = api.normalizeBaseURL(rawProfile.baseURL)
        let cleanName = rawProfile.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = ServerProfile(
            id: rawProfile.id,
            name: cleanName,
            baseURL: normalizedBase,
            token: rawProfile.token.trimmingCharacters(in: .whitespacesAndNewlines),
            pinnedCertSHA256: rawProfile.pinnedCertSHA256
        )
        let fetched = try await api.verifyConnection(profile: normalized)

        if let idx = profiles.firstIndex(where: { $0.id == normalized.id }) {
            profiles[idx] = normalized
        } else {
            profiles.append(normalized)
        }

        if switchToIt || activeProfileId == nil || activeProfileId == normalized.id {
            resetLiveStateForServerSwitch()
            activeProfileId = normalized.id
            sessionPrefs = KeychainStore.shared.loadSessionPrefs(for: normalized.id)
            api.configure(profile: normalized)
            sessions = fetched
            isLocked = false
            persistVault()
            startConnectedServices(forceReconnect: true)
            showNotice("已连接到「\(normalized.displayName)」")
        } else {
            // Re-point API TLS delegate back to currently active profile
            api.configure(profile: profile)
            persistVault()
            showNotice("已保存服务器「\(normalized.displayName)」")
        }
    }

    func switchServer(to id: UUID) {
        guard id != activeProfileId,
              let target = profiles.first(where: { $0.id == id }) else { return }
        resetLiveStateForServerSwitch()
        activeProfileId = target.id
        sessionPrefs = KeychainStore.shared.loadSessionPrefs(for: target.id)
        api.configure(profile: target)
        persistVault()
        startConnectedServices(forceReconnect: true)
        showNotice("已切换到「\(target.displayName)」")
    }

    func removeServer(id: UUID) {
        let wasActive = (activeProfileId == id)
        profiles.removeAll { $0.id == id }
        if profiles.isEmpty {
            resetLiveStateForServerSwitch()
            activeProfileId = nil
            api.configure(profile: nil)
            sessionPrefs = SessionOrganizationPrefs()
            KeychainStore.shared.clearAll()
            return
        }
        if wasActive, let fallback = profiles.first {
            resetLiveStateForServerSwitch()
            activeProfileId = fallback.id
            sessionPrefs = KeychainStore.shared.loadSessionPrefs(for: fallback.id)
            api.configure(profile: fallback)
            persistVault()
            startConnectedServices(forceReconnect: true)
            showNotice("已切换到「\(fallback.displayName)」")
        } else {
            persistVault()
        }
    }

    func signOutAllServers() {
        resetLiveStateForServerSwitch()
        profiles = []
        activeProfileId = nil
        api.configure(profile: nil)
        sessionPrefs = SessionOrganizationPrefs()
        KeychainStore.shared.clearAll()
    }

    // MARK: - Session Prefix Folding & Visibility (parity with public/session-visibility.js)

    func updateSessionPrefixes(folderPrefixes: [String], hiddenPrefixes: [String]) {
        sessionPrefs.folderPrefixes = SessionOrganizationPrefs.normalize(folderPrefixes)
        sessionPrefs.hiddenPrefixes = SessionOrganizationPrefs.normalize(hiddenPrefixes)
        sessionPrefs.expandedFolders = sessionPrefs.expandedFolders.filter { sessionPrefs.folderPrefixes.contains($0) }
        if let id = activeProfileId {
            KeychainStore.shared.saveSessionPrefs(sessionPrefs, for: id)
        }
    }

    func isFolderExpanded(_ prefix: String) -> Bool {
        sessionPrefs.expandedFolders.contains(prefix)
    }

    func toggleFolderExpanded(_ prefix: String) {
        if let idx = sessionPrefs.expandedFolders.firstIndex(of: prefix) {
            sessionPrefs.expandedFolders.remove(at: idx)
        } else {
            sessionPrefs.expandedFolders.append(prefix)
        }
        if let id = activeProfileId {
            KeychainStore.shared.saveSessionPrefs(sessionPrefs, for: id)
        }
    }

    func visibleAndHiddenSessions(from list: [CodeckSession]) -> (visible: [CodeckSession], hiddenCount: Int) {
        let hidden = sessionPrefs.hiddenPrefixes
        guard !hidden.isEmpty else { return (list, 0) }
        var vis: [CodeckSession] = []
        var hid = 0
        for s in list {
            if hidden.contains(where: { s.name.hasPrefix($0) }) {
                hid += 1
            } else {
                vis.append(s)
            }
        }
        return (vis, hid)
    }

    func groupedSessions(from list: [CodeckSession]) -> [SessionListEntry] {
        let sortedPrefixes = SessionOrganizationPrefs.normalize(sessionPrefs.folderPrefixes)
            .sorted { $0.count > $1.count }
        guard !sortedPrefixes.isEmpty else {
            return list.map { .session($0) }
        }
        var folderOrder: [String] = []
        var folderMap: [String: [CodeckSession]] = [:]
        var standalone: [SessionListEntry] = []

        for session in list {
            if let matchedPrefix = sortedPrefixes.first(where: { session.name.hasPrefix($0) }) {
                if folderMap[matchedPrefix] == nil {
                    folderOrder.append(matchedPrefix)
                    folderMap[matchedPrefix] = []
                }
                folderMap[matchedPrefix]?.append(session)
            } else {
                standalone.append(.session(session))
            }
        }
        let folders: [SessionListEntry] = folderOrder.compactMap { prefix in
            guard let items = folderMap[prefix], !items.isEmpty else { return nil }
            return .folder(prefix: prefix, sessions: items)
        }
        return folders + standalone
    }

    func suggestedFolderPrefixes() -> [PrefixSuggestion] {
        var counts: [String: Int] = [:]
        let separators: [Character] = ["-", "_", "/"]
        for s in sessions {
            for sep in separators {
                if let idx = s.name.firstIndex(of: sep) {
                    let prefix = String(s.name[...idx])
                    if prefix.count >= 2 && prefix.count < s.name.count {
                        counts[prefix, default: 0] += 1
                    }
                    break
                }
            }
        }
        return counts
            .filter { $0.value >= 2 }
            .map { PrefixSuggestion(prefix: $0.key, count: $0.value) }
            .sorted { ($0.count != $1.count) ? ($0.count > $1.count) : ($0.prefix < $1.prefix) }
    }

    // MARK: - Biometrics & Lifecycle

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

    func thread(for sessionName: String) -> ThreadPayload? {
        threadsBySession[sessionName]
    }

    func reloadThreadIfPresent(sessionName: String) async {
        if let session = sessions.first(where: { $0.name == sessionName }) {
            await loadThread(for: session)
        } else {
            await refreshSessions()
            if let session = sessions.first(where: { $0.name == sessionName }) {
                await loadThread(for: session)
            }
        }
    }

    func loadThread(for session: CodeckSession) async {
        guard let kind = session.agent?.kind, let threadId = session.agent?.id, !threadId.isEmpty else {
            threadsBySession[session.name] = ThreadPayload(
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
            threadErrorsBySession[session.name] = nil
            return
        }

        loadingSessions.insert(session.name)
        threadErrorsBySession[session.name] = nil
        defer { loadingSessions.remove(session.name) }

        if connectionState != .connected && connectionState != .connecting, let profile {
            socket.connect(profile: profile)
        }

        do {
            let result = try await socket.sendRPC(type: "openThread", payload: [
                "provider": kind,
                "threadId": threadId,
                "tmuxSession": session.name,
                "readOnly": true,
            ])
            if let threadDict = result["thread"] as? [String: Any] {
                threadsBySession[session.name] = ThreadParser.parseThread(threadDict, fallbackProvider: kind)
                threadErrorsBySession[session.name] = nil
            } else {
                threadErrorsBySession[session.name] = "服务器未返回对话数据，请下拉或点下方按钮重试。"
            }
        } catch {
            threadErrorsBySession[session.name] = error.localizedDescription
        }
    }

    func loadEarlierHistory(for session: CodeckSession) async {
        guard let kind = session.agent?.kind,
              let threadId = session.agent?.id, !threadId.isEmpty,
              let existing = threadsBySession[session.name],
              existing.truncated,
              !loadingHistorySessions.contains(session.name) else { return }

        loadingHistorySessions.insert(session.name)
        defer { loadingHistorySessions.remove(session.name) }

        var payload: [String: Any] = [
            "provider": kind,
            "threadId": threadId,
            "limit": 20,
        ]
        if let cursor = existing.historyCursor, !cursor.isEmpty {
            payload["cursor"] = cursor
        } else if let oldest = existing.oldestTurnId ?? existing.turns.first?.id {
            payload["beforeTurnId"] = oldest
        }

        do {
            let result = try await socket.sendRPC(type: "loadThreadHistory", payload: payload)
            let page = ThreadParser.parseThread([
                "id": existing.id,
                "provider": existing.provider,
                "turns": result["turns"] ?? [],
                "truncated": result["truncated"] ?? false,
                "oldestTurnId": result["oldestTurnId"] as Any,
                "historyCursor": (result["nextCursor"] as? String) as Any,
            ], fallbackProvider: kind)

            let existingIds = Set(existing.turns.map(\.id))
            let uniqueOlder = page.turns.filter { !existingIds.contains($0.id) }
            threadsBySession[session.name] = ThreadPayload(
                id: existing.id,
                provider: existing.provider,
                turns: uniqueOlder + existing.turns,
                truncated: page.truncated,
                historyCursor: page.historyCursor,
                oldestTurnId: page.oldestTurnId ?? uniqueOlder.first?.id ?? existing.oldestTurnId,
                livePaneOutput: existing.livePaneOutput,
                historyLoading: false,
                historyError: nil
            )
        } catch {
            bannerError = "加载更早历史失败：\(error.localizedDescription)"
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
