import SwiftUI

struct SessionsView: View {
    @EnvironmentObject private var store: CodeckStore

    @State private var searchText = ""
    @State private var showNewSession = false
    @State private var showFoldersSheet = false
    @State private var showAddServerSheet = false
    @State private var navigationPath: [String] = []
    @State private var sessionToClose: CodeckSession?

    private var visibilityResult: (visible: [CodeckSession], hiddenCount: Int) {
        store.visibleAndHiddenSessions(from: store.sessions)
    }

    private var filteredSessions: [CodeckSession] {
        let base = visibilityResult.visible
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return base }
        return base.filter { s in
            s.name.lowercased().contains(q)
            || s.displayTitle.lowercased().contains(q)
            || (s.agent?.kind.lowercased().contains(q) ?? false)
        }
    }

    private var groupedEntries: [SessionListEntry] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !q.isEmpty {
            return filteredSessions.map { .session($0) }
        }
        return store.groupedSessions(from: filteredSessions)
    }

    var body: some View {
        NavigationStack(path: $navigationPath) {
            Group {
                if store.sessions.isEmpty && store.isRefreshingSessions {
                    ProgressView("正在读取会话…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if filteredSessions.isEmpty {
                    ContentUnavailableView(
                        searchText.isEmpty ? "还没有运行中的会话" : "没有匹配的会话",
                        systemImage: "terminal",
                        description: Text(searchText.isEmpty ? "点击右上角 ＋ 创建新的 Codex / Claude / AGY 会话。" : "请更换搜索关键词。")
                    )
                } else {
                    List {
                        if store.hasAvailableUpdate, let rel = store.releaseInfo, let v = rel.version {
                            Section {
                                Button {
                                    store.selectedTab = .settings
                                } label: {
                                    HStack(spacing: 10) {
                                        Image(systemName: "arrow.down.circle.fill")
                                            .font(.title3)
                                            .foregroundStyle(CodeckTheme.accent)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text("发现新版本 v\(v)")
                                                .font(.subheadline.weight(.semibold))
                                                .foregroundStyle(.primary)
                                            Text("点击前往「设置 → 在线升级」更新")
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                        }
                                        Spacer()
                                        Image(systemName: "chevron.right")
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }

                        Section {
                            ForEach(groupedEntries) { entry in
                                switch entry {
                                case .folder(let prefix, let folderSessions):
                                    let isExpanded = store.isFolderExpanded(prefix)
                                    Button {
                                        withAnimation(.easeInOut(duration: 0.18)) {
                                            store.toggleFolderExpanded(prefix)
                                        }
                                    } label: {
                                        SessionFolderRowView(
                                            prefix: prefix,
                                            sessions: folderSessions,
                                            isExpanded: isExpanded
                                        )
                                    }
                                    .buttonStyle(.plain)

                                    if isExpanded {
                                        ForEach(folderSessions) { session in
                                            sessionRowLink(session, indented: true)
                                        }
                                    }

                                case .session(let session):
                                    sessionRowLink(session, indented: false)
                                }
                            }
                        } footer: {
                            if visibilityResult.hiddenCount > 0 {
                                Text("已按前缀隐藏 \(visibilityResult.hiddenCount) 个会话 · 点击右上角目录按钮可调整规则。")
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                }
            }
            .navigationTitle("会话")
            .searchable(text: $searchText, prompt: "搜索会话名称")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    serverSwitcherMenu
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button { showFoldersSheet = true } label: {
                        Image(systemName: store.sessionPrefs.folderPrefixes.isEmpty ? "folder" : "folder.fill")
                    }
                    .accessibilityLabel("前缀目录分组与隐藏")

                    Button { showNewSession = true } label: {
                        Image(systemName: "plus.circle.fill")
                            .font(.title3)
                    }
                    .accessibilityLabel("新建会话")
                }
            }
            .refreshable {
                await store.refreshSessions()
            }
            .navigationDestination(for: String.self) { sessionName in
                ChatView(sessionName: sessionName)
            }
            .sheet(isPresented: $showNewSession) {
                NewSessionSheet { createdName in
                    showNewSession = false
                    Task {
                        await store.refreshSessions()
                        navigationPath = [createdName]
                    }
                }
            }
            .sheet(isPresented: $showFoldersSheet) {
                SessionFoldersSheet()
            }
            .sheet(isPresented: $showAddServerSheet) {
                ServerEditorSheet(editing: nil, switchImmediately: true)
            }
            .alert("关闭会话？", isPresented: Binding(
                get: { sessionToClose != nil },
                set: { if !$0 { sessionToClose = nil } }
            )) {
                Button("取消", role: .cancel) { sessionToClose = nil }
                Button("关闭会话", role: .destructive) {
                    if let target = sessionToClose {
                        sessionToClose = nil
                        Task { await close(target) }
                    }
                }
            } message: {
                Text("将结束 tmux 会话「\(sessionToClose?.name ?? "")」及其中运行的进程，操作无法撤销。")
            }
            .onChange(of: store.activeSessionName) { _, newName in
                guard let newName, !newName.isEmpty else { return }
                navigationPath = [newName]
                store.activeSessionName = nil
            }
            .onChange(of: store.activeProfileId) { _, _ in
                navigationPath = []
            }
            .onAppear {
                if let pending = store.activeSessionName, !pending.isEmpty {
                    navigationPath = [pending]
                    store.activeSessionName = nil
                }
            }
        }
    }

    @ViewBuilder
    private func sessionRowLink(_ session: CodeckSession, indented: Bool) -> some View {
        NavigationLink(value: session.name) {
            SessionRowView(session: session)
                .padding(.leading, indented ? 18 : 0)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                sessionToClose = session
            } label: {
                Label("关闭", systemImage: "xmark.circle")
            }
            Button {
                Task { await handoff(session) }
            } label: {
                Label("交接重置", systemImage: "arrow.triangle.2.circlepath")
            }
            .tint(CodeckTheme.accent)
        }
    }

    private var serverSwitcherMenu: some View {
        Menu {
            Section("切换服务器") {
                ForEach(store.profiles) { srv in
                    Button {
                        store.switchServer(to: srv.id)
                    } label: {
                        HStack {
                            Text(srv.displayName)
                            if srv.id == store.activeProfileId {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            }
            Divider()
            Button {
                showAddServerSheet = true
            } label: {
                Label("添加新服务器…", systemImage: "plus.circle")
            }
            Button {
                store.selectedTab = .settings
            } label: {
                Label("管理服务器", systemImage: "server.rack")
            }
        } label: {
            HStack(spacing: 5) {
                Circle()
                    .fill(connectionDotColor)
                    .frame(width: 8, height: 8)
                Text(store.profile?.displayName ?? connectionLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .frame(maxWidth: 135, alignment: .leading)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(Color.secondary.opacity(0.14), in: Capsule())
        }
    }

    private var connectionDotColor: Color {
        switch store.connectionState {
        case .connected: return CodeckTheme.success
        case .connecting: return CodeckTheme.warning
        case .disconnected, .error: return CodeckTheme.danger
        }
    }

    private var connectionLabel: String {
        switch store.connectionState {
        case .connected: return "在线"
        case .connecting: return "连接中"
        case .disconnected: return "未连接"
        case .error: return "重连中"
        }
    }

    private func close(_ session: CodeckSession) async {
        do {
            try await store.api.closeSession(name: session.name)
            store.showNotice("已关闭会话 \(session.name)。")
            await store.refreshSessions()
            await store.refreshInbox(silent: true)
        } catch {
            store.bannerError = error.localizedDescription
        }
    }

    private func handoff(_ session: CodeckSession) async {
        do {
            let result = try await store.api.handoffSession(name: session.name)
            store.showNotice("已完成交接重置：\(result)")
            await store.refreshSessions()
        } catch {
            store.bannerError = error.localizedDescription
        }
    }
}

private struct SessionFolderRowView: View {
    let prefix: String
    let sessions: [CodeckSession]
    let isExpanded: Bool

    private var workingCount: Int {
        sessions.filter { $0.effectiveExecutionState == "working" || $0.effectiveExecutionState == "background" }.count
    }

    private var attentionCount: Int {
        sessions.filter {
            $0.agent?.question != nil
            || ($0.checkpoint?.stale != true && !($0.checkpoint?.progress?.needsUser ?? "").isEmpty)
            || $0.checkpoint?.attention?.kind == "failed"
        }.count
    }

    private var folderDotColor: Color? {
        if attentionCount > 0 { return CodeckTheme.danger }
        if workingCount > 0 { return CodeckTheme.warning }
        return nil
    }

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                .font(.caption.weight(.bold))
                .foregroundStyle(.secondary)
                .frame(width: 14)

            Image(systemName: isExpanded ? "folder.fill" : "folder")
                .font(.body)
                .foregroundStyle(CodeckTheme.accent)

            VStack(alignment: .leading, spacing: 2) {
                Text(prefix)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                if workingCount > 0 || attentionCount > 0 {
                    let meta = [
                        attentionCount > 0 ? "\(attentionCount) 待关注" : nil,
                        workingCount > 0 ? "\(workingCount) 运行中" : nil,
                    ].compactMap { $0 }.joined(separator: " · ")
                    Text(meta)
                        .font(.caption2)
                        .foregroundStyle(attentionCount > 0 ? CodeckTheme.danger : CodeckTheme.warning)
                }
            }

            Spacer()

            if let dot = folderDotColor {
                Circle()
                    .fill(dot)
                    .frame(width: 8, height: 8)
            }

            PillBadge(text: "\(sessions.count)", color: .secondary)
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
    }
}

private struct SessionRowView: View {
    let session: CodeckSession
    @Environment(\.colorScheme) private var scheme

    private var needsAttention: Bool {
        session.agent?.question != nil
        || (session.checkpoint?.stale != true && !(session.checkpoint?.progress?.needsUser ?? "").isEmpty)
        || session.checkpoint?.attention?.kind == "failed"
    }

    var body: some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(CodeckTheme.elevated(scheme))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(CodeckTheme.border(scheme), lineWidth: 1)
                    )
                Text(CodeckTheme.providerGlyph(session.agent?.kind))
                    .font(.system(size: 13, weight: .bold, design: .monospaced))
                    .foregroundStyle(session.agent != nil ? CodeckTheme.accent : .secondary)
            }
            .frame(width: 38, height: 38)

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(session.displayTitle)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    Spacer()
                    Circle()
                        .fill(CodeckTheme.statusColor(executionState: session.effectiveExecutionState, needsAttention: needsAttention))
                        .frame(width: 8, height: 8)
                }

                let subtitle = [
                    session.displayTitle != session.name ? session.name : CodeckTheme.providerName(session.agent?.kind),
                    CodeckTheme.relativeTime(fromMs: session.activityAt ?? session.createdAt),
                ].filter { !$0.isEmpty }.joined(separator: " · ")

                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)

                if let cp = session.checkpoint, cp.stale != true {
                    let note = cp.progress?.needsUser?.isEmpty == false ? "等你回答：\(cp.progress!.needsUser!)" : (cp.progress?.current ?? cp.text ?? "")
                    if !note.isEmpty {
                        Text(note)
                            .font(.caption2)
                            .foregroundStyle(cp.progress?.needsUser?.isEmpty == false ? CodeckTheme.warning : .secondary)
                            .lineLimit(1)
                    }
                }
            }
        }
        .padding(.vertical, 3)
    }
}

private struct SessionFoldersSheet: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.dismiss) private var dismiss

    @State private var folderText = ""
    @State private var hiddenText = ""

    private var parsedFolders: [String] {
        SessionOrganizationPrefs.parseMultiline(folderText)
    }

    var body: some View {
        NavigationStack {
            Form {
                let suggestions = store.suggestedFolderPrefixes()
                if !suggestions.isEmpty {
                    Section {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(suggestions) { item in
                                    let active = parsedFolders.contains(item.prefix)
                                    Button {
                                        toggleSuggestion(item.prefix)
                                    } label: {
                                        HStack(spacing: 4) {
                                            Image(systemName: active ? "checkmark.circle.fill" : "plus.circle")
                                                .font(.caption)
                                            Text("\(item.prefix) (\(item.count))")
                                                .font(.caption.weight(.semibold))
                                        }
                                        .foregroundStyle(active ? .white : .primary)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(active ? CodeckTheme.accent : Color.secondary.opacity(0.15), in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    } header: {
                        Text("检测到可折叠目录前缀（点选开关）")
                    }
                }

                Section {
                    TextEditor(text: $folderText)
                        .font(.system(.callout, design: .monospaced))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .frame(minHeight: 88)
                } header: {
                    Text("按前缀折叠到目录（每行一个前缀）")
                } footer: {
                    Text("与网页端规则一致：例如输入 invest-，所有以 invest- 开头的会话会归入同一可折叠目录，默认收起。")
                }

                Section {
                    TextEditor(text: $hiddenText)
                        .font(.system(.callout, design: .monospaced))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .frame(minHeight: 68)
                } header: {
                    Text("隐藏会话前缀（可选，每行一个前缀）")
                } footer: {
                    Text("仅在当前设备的会话列表隐藏，不会关闭服务器上的会话。")
                }
            }
            .navigationTitle("目录分组与隐藏")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        store.updateSessionPrefixes(
                            folderPrefixes: SessionOrganizationPrefs.parseMultiline(folderText),
                            hiddenPrefixes: SessionOrganizationPrefs.parseMultiline(hiddenText)
                        )
                        dismiss()
                    }
                }
            }
            .onAppear {
                folderText = store.sessionPrefs.folderPrefixes.joined(separator: "\n")
                hiddenText = store.sessionPrefs.hiddenPrefixes.joined(separator: "\n")
            }
        }
    }

    private func toggleSuggestion(_ prefix: String) {
        var list = SessionOrganizationPrefs.parseMultiline(folderText)
        if let idx = list.firstIndex(of: prefix) {
            list.remove(at: idx)
        } else {
            list.append(prefix)
        }
        folderText = list.joined(separator: "\n")
    }
}

private struct NewSessionSheet: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.dismiss) private var dismiss

    let onCreated: (String) -> Void

    @State private var name = ""
    @State private var client = "codex"
    @State private var cwd = ""
    @State private var resume = false
    @State private var isCreating = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("基本配置") {
                    TextField("会话名称（如 feature-auth）", text: $name)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Picker("运行方式", selection: $client) {
                        Text("Antigravity (AGY)").tag("agy")
                        Text("Codex").tag("codex")
                        Text("Claude Code").tag("claude")
                        Text("Qoder CLI").tag("qodercli")
                        Text("Shell 空白终端").tag("shell")
                    }
                    TextField("工作目录（可选，绝对路径）", text: $cwd)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if client != "shell" {
                        Toggle("继续历史会话（resume）", isOn: $resume)
                    }
                }

                if let error {
                    Section { Text(error).foregroundStyle(CodeckTheme.danger).font(.footnote) }
                }
            }
            .navigationTitle("新建会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isCreating ? "创建中…" : "创建") { Task { await create() } }
                        .disabled(isCreating || name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .onAppear {
                let df = DateFormatter()
                df.dateFormat = "HHmm"
                name = "agent-\(df.string(from: Date()))"
                cwd = store.sessions.compactMap(\.effectiveCwd).first ?? ""
            }
        }
    }

    private func create() async {
        isCreating = true
        error = nil
        defer { isCreating = false }
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            try await store.api.createSession(name: cleanName, client: client, cwd: cwd, resume: resume)
            onCreated(cleanName)
        } catch {
            self.error = error.localizedDescription
        }
    }
}
