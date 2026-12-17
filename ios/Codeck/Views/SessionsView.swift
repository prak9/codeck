import SwiftUI

struct SessionsView: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.colorScheme) private var scheme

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
                        .font(CodeckTheme.ui(13))
                        .foregroundStyle(CodeckTheme.muted(scheme))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(CodeckTheme.drawerSurface(scheme))
                } else if filteredSessions.isEmpty {
                    VStack(spacing: 12) {
                        Text("$_")
                            .font(CodeckTheme.courier(26, bold: true))
                            .foregroundStyle(CodeckTheme.subtle(scheme))
                        Text(searchText.isEmpty ? "还没有运行中的会话" : "没有匹配的会话")
                            .font(CodeckTheme.ui(14, weight: .semibold))
                            .foregroundStyle(CodeckTheme.ink(scheme))
                        Text(searchText.isEmpty ? "点击右上角 ＋ 创建新的 Codex / Claude / AGY 会话。" : "请更换搜索关键词。")
                            .font(CodeckTheme.ui(12))
                            .foregroundStyle(CodeckTheme.muted(scheme))
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(.horizontal, 28)
                    .background(CodeckTheme.drawerSurface(scheme))
                } else {
                    List {
                        if store.hasAvailableUpdate, let rel = store.releaseInfo, let v = rel.version {
                            Button {
                                store.selectedTab = .settings
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: "arrow.down.circle.fill")
                                        .font(.system(size: 18))
                                        .foregroundStyle(CodeckTheme.accentColor(scheme))
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("发现新版本 v\(v)")
                                            .font(CodeckTheme.ui(13, weight: .semibold))
                                            .foregroundStyle(CodeckTheme.ink(scheme))
                                        Text("前往「设置 → 在线升级」获取新版 IPA")
                                            .font(CodeckTheme.ui(11.5))
                                            .foregroundStyle(CodeckTheme.muted(scheme))
                                    }
                                    Spacer()
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(CodeckTheme.subtle(scheme))
                                }
                                .padding(.vertical, 6)
                                .padding(.horizontal, 12)
                                .background(CodeckTheme.accentSoft(scheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(CodeckTheme.accentColor(scheme).opacity(0.25), lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                            .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                        }

                        ForEach(groupedEntries) { entry in
                            switch entry {
                            case .folder(let prefix, let folderSessions):
                                let isExpanded = store.isFolderExpanded(prefix)
                                Button {
                                    withAnimation(.easeInOut(duration: 0.16)) {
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
                                .listRowInsets(EdgeInsets(top: 3, leading: 10, bottom: 3, trailing: 10))
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.hidden)

                                if isExpanded {
                                    ForEach(Array(folderSessions.enumerated()), id: \.element.id) { idx, session in
                                        sessionRowLink(session, indented: true, index: idx + 1)
                                    }
                                }

                            case .session(let session):
                                sessionRowLink(session, indented: false, index: nil)
                            }
                        }

                        if visibilityResult.hiddenCount > 0 {
                            Button {
                                showFoldersSheet = true
                            } label: {
                                Text("已按前缀隐藏 \(visibilityResult.hiddenCount) 个会话 · 点此调整规则")
                                    .font(CodeckTheme.ui(11.5))
                                    .foregroundStyle(CodeckTheme.subtle(scheme))
                                    .frame(maxWidth: .infinity, alignment: .center)
                                    .padding(.vertical, 10)
                            }
                            .buttonStyle(.plain)
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                        }
                    }
                    .listStyle(.plain)
                    .scrollContentBackground(.hidden)
                    .background(CodeckTheme.drawerSurface(scheme))
                }
            }
            .navigationTitle("运行中的会话")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $searchText, prompt: "搜索会话名称")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    serverSwitcherMenu
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button { showFoldersSheet = true } label: {
                        Image(systemName: store.sessionPrefs.folderPrefixes.isEmpty ? "folder" : "folder.fill")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(store.sessionPrefs.folderPrefixes.isEmpty ? CodeckTheme.muted(scheme) : CodeckTheme.accentColor(scheme))
                    }
                    .accessibilityLabel("前缀目录分组与隐藏")

                    Button { showNewSession = true } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(CodeckTheme.ink(scheme))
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
    private func sessionRowLink(_ session: CodeckSession, indented: Bool, index: Int?) -> some View {
        NavigationLink(value: session.name) {
            HStack(spacing: 0) {
                if indented {
                    Rectangle()
                        .fill(CodeckTheme.border(scheme))
                        .frame(width: 1)
                        .padding(.leading, 16)
                        .padding(.trailing, 8)
                }
                SessionRowView(session: session, indexNumber: index)
            }
        }
        .listRowInsets(EdgeInsets(top: 2, leading: 10, bottom: 2, trailing: 14))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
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
            .tint(CodeckTheme.accentColor(scheme))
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
            HStack(spacing: 6) {
                PresenceDot(color: connectionDotColor, size: 6.5)
                Text(store.profile?.displayName ?? connectionLabel)
                    .font(CodeckTheme.ui(12, weight: .semibold))
                    .foregroundStyle(CodeckTheme.ink(scheme))
                    .lineLimit(1)
                    .frame(maxWidth: 112, alignment: .leading)
                Image(systemName: "chevron.down")
                    .font(.system(size: 8.5, weight: .bold))
                    .foregroundStyle(CodeckTheme.subtle(scheme))
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(CodeckTheme.elevated(scheme), in: Capsule())
            .overlay(Capsule().stroke(CodeckTheme.border(scheme), lineWidth: 1))
        }
    }

    private var connectionDotColor: Color {
        switch store.connectionState {
        case .connected: return CodeckTheme.successColor(scheme)
        case .connecting: return CodeckTheme.warningColor(scheme)
        case .disconnected, .error: return CodeckTheme.dangerColor(scheme)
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
    @Environment(\.colorScheme) private var scheme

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
        if attentionCount > 0 { return CodeckTheme.dangerColor(scheme) }
        if workingCount > 0 { return CodeckTheme.warningColor(scheme) }
        return nil
    }

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(CodeckTheme.subtle(scheme))
                .frame(width: 12)

            Image(systemName: isExpanded ? "folder.fill" : "folder")
                .font(.system(size: 15, weight: .regular))
                .foregroundStyle(isExpanded ? CodeckTheme.accentText(scheme) : CodeckTheme.muted(scheme))
                .frame(width: 21)

            Text(prefix)
                .font(CodeckTheme.ui(13, weight: .semibold))
                .foregroundStyle(isExpanded ? CodeckTheme.accentText(scheme) : CodeckTheme.ink(scheme))
                .lineLimit(1)

            Spacer(minLength: 4)

            if let dot = folderDotColor {
                PresenceDot(color: dot, size: 6.5)
                    .padding(.trailing, 2)
            }

            Text("\(sessions.count)")
                .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                .foregroundStyle(CodeckTheme.subtle(scheme))
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(CodeckTheme.elevated(scheme), in: Capsule())
                .overlay(Capsule().stroke(CodeckTheme.border(scheme), lineWidth: 1))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(isExpanded ? CodeckTheme.elevated(scheme).opacity(0.6) : Color.clear, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .contentShape(Rectangle())
    }
}

private struct SessionRowView: View {
    let session: CodeckSession
    let indexNumber: Int?
    @Environment(\.colorScheme) private var scheme

    private var needsAttention: Bool {
        session.agent?.question != nil
        || (session.checkpoint?.stale != true && !(session.checkpoint?.progress?.needsUser ?? "").isEmpty)
        || session.checkpoint?.attention?.kind == "failed"
    }

    var body: some View {
        HStack(spacing: 9) {
            if let indexNumber {
                Text("\(indexNumber)")
                    .font(CodeckTheme.courier(10))
                    .foregroundStyle(CodeckTheme.subtle(scheme))
                    .frame(width: 16, alignment: .trailing)
            }

            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(scheme == .dark ? Color.white.opacity(0.05) : Color.black.opacity(0.035))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .stroke(CodeckTheme.borderStrong(scheme), lineWidth: 1)
                    )
                Text(CodeckTheme.providerGlyph(session.agent?.kind))
                    .font(CodeckTheme.courier(11.5, bold: true))
                    .foregroundStyle(scheme == .dark ? Color(red: 0.851, green: 0.851, blue: 0.863) : Color(red: 0.188, green: 0.188, blue: 0.200))
            }
            .frame(width: 30, height: 30)

            VStack(alignment: .leading, spacing: 3) {
                Text(session.displayTitle)
                    .font(CodeckTheme.ui(13.5, weight: .semibold))
                    .foregroundStyle(CodeckTheme.ink(scheme))
                    .lineLimit(1)

                let subtitle = [
                    session.displayTitle != session.name ? session.name : CodeckTheme.providerName(session.agent?.kind),
                    statusSummaryText,
                ].filter { !$0.isEmpty }.joined(separator: " · ")

                Text(subtitle)
                    .font(CodeckTheme.ui(11.5))
                    .foregroundStyle(CodeckTheme.muted(scheme))
                    .lineLimit(1)

                if let cp = session.checkpoint, cp.stale != true {
                    let note = cp.progress?.needsUser?.isEmpty == false ? "等你回答：\(cp.progress!.needsUser!)" : (cp.progress?.current ?? cp.text ?? "")
                    if !note.isEmpty {
                        Text(note)
                            .font(CodeckTheme.ui(11))
                            .foregroundStyle(cp.progress?.needsUser?.isEmpty == false ? CodeckTheme.warningColor(scheme) : CodeckTheme.subtle(scheme))
                            .lineLimit(1)
                    }
                }
            }

            Spacer(minLength: 4)

            PresenceDot(
                color: CodeckTheme.statusColor(
                    executionState: session.effectiveExecutionState,
                    needsAttention: needsAttention,
                    scheme: scheme
                ),
                size: 7
            )
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 8)
    }

    private var statusSummaryText: String {
        switch session.effectiveExecutionState {
        case "working": return "运行中"
        case "background": return "后台运行"
        default:
            let rel = CodeckTheme.relativeTime(fromMs: session.activityAt ?? session.createdAt)
            return rel.isEmpty ? "就绪" : rel
        }
    }
}

private struct SessionFoldersSheet: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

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
                                                .font(CodeckTheme.ui(12, weight: .semibold))
                                        }
                                        .foregroundStyle(active ? .white : CodeckTheme.ink(scheme))
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(active ? CodeckTheme.accentColor(scheme) : CodeckTheme.elevated(scheme), in: Capsule())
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
                        .font(CodeckTheme.courier(14))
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
                        .font(CodeckTheme.courier(14))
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
