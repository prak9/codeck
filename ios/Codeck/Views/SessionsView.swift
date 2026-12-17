import SwiftUI

struct SessionsView: View {
    @EnvironmentObject private var store: CodeckStore

    @State private var searchText = ""
    @State private var showNewSession = false
    @State private var navigationPath: [String] = []
    @State private var sessionToClose: CodeckSession?

    private var filteredSessions: [CodeckSession] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return store.sessions }
        return store.sessions.filter { s in
            s.name.lowercased().contains(q)
            || s.displayTitle.lowercased().contains(q)
            || (s.agent?.kind.lowercased().contains(q) ?? false)
        }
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
                        ForEach(filteredSessions) { session in
                            NavigationLink(value: session.name) {
                                SessionRowView(session: session)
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
                    }
                    .listStyle(.insetGrouped)
                }
            }
            .navigationTitle("会话")
            .searchable(text: $searchText, prompt: "搜索会话名称")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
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
            .onAppear {
                if let pending = store.activeSessionName, !pending.isEmpty {
                    navigationPath = [pending]
                    store.activeSessionName = nil
                }
            }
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
