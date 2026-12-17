import SwiftUI
import UIKit
import PhotosUI
import UniformTypeIdentifiers

struct ChatView: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.colorScheme) private var scheme

    let sessionName: String

    @State private var draft = ""
    @State private var showTerminalSheet = false
    @State private var showPhotoPicker = false
    @State private var selectedPhoto: PhotosPickerItem?
    @State private var showFileImporter = false
    @State private var isUploading = false
    @State private var showStopConfirm = false
    @State private var knownLastTurnId: String?
    @StateObject private var speech = SpeechDictation()

    private var session: CodeckSession? {
        store.sessions.first { $0.name == sessionName }
    }

    private var thread: ThreadPayload? {
        store.thread(for: sessionName)
    }

    private var isLoading: Bool {
        store.loadingSessions.contains(sessionName)
    }

    private var isLoadingHistory: Bool {
        store.loadingHistorySessions.contains(sessionName)
    }

    private var loadError: String? {
        store.threadErrorsBySession[sessionName]
    }

    private var sessionPending: [PendingInteraction] {
        (store.inbox?.todos.interactions ?? []).filter { $0.target.session == sessionName }
    }

    private var canSendAgentMessage: Bool {
        guard let id = session?.agent?.id, !id.isEmpty else { return false }
        return true
    }

    var body: some View {
        VStack(spacing: 0) {
            transcriptArea
            Divider()
            composerArea
        }
        .background(CodeckTheme.surface(scheme).ignoresSafeArea())
        .navigationTitle(session?.displayTitle ?? sessionName)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    showTerminalSheet = true
                } label: {
                    Image(systemName: "terminal")
                }
                .accessibilityLabel("打开完整终端")

                Menu {
                    Button {
                        Task { await reloadCurrentThread() }
                    } label: {
                        Label("刷新对话", systemImage: "arrow.clockwise")
                    }
                    Divider()
                    Button {
                        Task { await quickSend(CodeckStore.progressPrompt) }
                    } label: {
                        Label("询问 Agent 进度 (?)", systemImage: "questionmark.circle")
                    }
                    Button {
                        Task { await quickSend(CodeckStore.continuePrompt) }
                    } label: {
                        Label("确认并继续推进 (✓)", systemImage: "checkmark.circle")
                    }
                    Divider()
                    Button {
                        Task { await handoffCurrent() }
                    } label: {
                        Label("交接并原地重置", systemImage: "arrow.triangle.2.circlepath")
                    }
                    Button(role: .destructive) {
                        showStopConfirm = true
                    } label: {
                        Label("中断当前运行", systemImage: "stop.circle")
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
            }
        }
        .sheet(isPresented: $showTerminalSheet) {
            let encoded = sessionName.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? sessionName
            AuthenticatedWebSheet(title: "\(sessionName) · 终端", path: "/?session=\(encoded)")
        }
        .photosPicker(isPresented: $showPhotoPicker, selection: $selectedPhoto, matching: .images)
        .fileImporter(isPresented: $showFileImporter, allowedContentTypes: [.item], allowsMultipleSelection: false) { result in
            if case .success(let urls) = result, let url = urls.first {
                Task { await uploadFile(url: url) }
            }
        }
        .onChange(of: selectedPhoto) { _, item in
            guard let item else { return }
            Task {
                await uploadPhoto(item)
                selectedPhoto = nil
            }
        }
        .alert("中断当前任务？", isPresented: $showStopConfirm) {
            Button("取消", role: .cancel) {}
            Button("发送中断", role: .destructive) {
                if let session { Task { await store.interrupt(session: session) } }
            }
        } message: {
            Text("向会话「\(sessionName)」发送停止信号，不会关闭 tmux 会话。")
        }
        .task(id: sessionName) {
            store.visibleChatSessionName = sessionName
            knownLastTurnId = thread?.turns.last?.id
            await reloadCurrentThread()
        }
        .onDisappear {
            if store.visibleChatSessionName == sessionName {
                store.visibleChatSessionName = nil
            }
            speech.stop()
        }
    }

    // MARK: - Transcript (Remote Mode Visual Parity)

    private var transcriptArea: some View {
        ScrollViewReader { proxy in
            ScrollView {
                // Eager VStack for bounded windowed turns avoids LazyVStack height-offset blank screens.
                VStack(alignment: .leading, spacing: 22) {
                    if let cp = session?.checkpoint, cp.stale != true,
                       let current = cp.progress?.current, !current.isEmpty {
                        CheckpointStrip(checkpoint: cp)
                    }

                    ForEach(sessionPending) { pending in
                        InlinePendingBanner(item: pending) { decision, answer in
                            Task {
                                do {
                                    try await store.api.answerPending(key: pending.key, target: pending.target, decision: decision, answer: answer)
                                    await store.refreshInbox(silent: true)
                                    await reloadCurrentThread()
                                } catch {
                                    store.bannerError = error.localizedDescription
                                }
                            }
                        }
                        .id("pending-\(pending.id)")
                    }

                    if let thread {
                        if thread.truncated, let session {
                            Button {
                                Task { await store.loadEarlierHistory(for: session) }
                            } label: {
                                HStack(spacing: 8) {
                                    if isLoadingHistory {
                                        ProgressView().controlSize(.small)
                                    } else {
                                        Image(systemName: "clock.arrow.circlepath")
                                            .font(.caption)
                                    }
                                    Text(isLoadingHistory ? "正在加载更早历史…" : "加载更早的对话历史")
                                        .font(.caption.weight(.medium))
                                }
                                .foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 10)
                                .background(CodeckTheme.card(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(CodeckTheme.border(scheme), lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                            .disabled(isLoadingHistory)
                        }

                        if let err = thread.historyError, !err.isEmpty {
                            Text("历史读取异常：\(err)")
                                .font(.footnote)
                                .foregroundStyle(CodeckTheme.danger)
                                .codeckCard()
                        }

                        if thread.turns.isEmpty && (thread.livePaneOutput ?? "").isEmpty {
                            VStack(spacing: 10) {
                                Text(CodeckTheme.providerGlyph(session?.agent?.kind))
                                    .font(.system(size: 28, weight: .bold, design: .monospaced))
                                    .foregroundStyle(CodeckTheme.accent)
                                Text("已连接到 \(sessionName)")
                                    .font(.headline)
                                Text(session?.agent == nil ? "这是一个 Shell 终端会话，点击右上角终端图标直接操作。" : "在下方发送消息，或点右上角切到完整终端模式。")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 48)
                        }

                        ForEach(thread.turns) { turn in
                            TurnSectionView(turn: turn)
                        }

                        if session?.effectiveExecutionState == "working" || !(thread.livePaneOutput ?? "").isEmpty {
                            TerminalActivityCard(
                                isWorking: session?.effectiveExecutionState == "working",
                                activityText: session?.agent?.activity,
                                liveOutput: thread.livePaneOutput
                            )
                        }
                    } else if isLoading {
                        VStack(spacing: 12) {
                            ProgressView()
                            Text("正在加载对话记录…")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, minHeight: 240)
                    } else {
                        VStack(spacing: 12) {
                            Image(systemName: "arrow.triangle.2.circlepath.circle")
                                .font(.largeTitle)
                                .foregroundStyle(CodeckTheme.accent)
                            Text(loadError ?? "暂未获取到对话记录")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                            Button("重新加载") {
                                Task { await reloadCurrentThread() }
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        }
                        .frame(maxWidth: .infinity, minHeight: 240)
                        .padding(.horizontal, 20)
                    }

                    Color.clear.frame(height: 6).id("chat-bottom")
                }
                .padding(.horizontal, 15)
                .padding(.vertical, 16)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await store.refreshSessions()
                await reloadCurrentThread()
            }
            .onChange(of: thread?.turns.last?.id) { oldId, newId in
                guard let newId, newId != knownLastTurnId else { return }
                let wasEmpty = (oldId == nil && knownLastTurnId == nil)
                knownLastTurnId = newId
                if !wasEmpty {
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo("chat-bottom", anchor: .bottom)
                    }
                }
            }
        }
    }

    // MARK: - Composer & Remote Quick Actions

    private var composerArea: some View {
        VStack(spacing: 0) {
            quickActionStrip
            Divider().opacity(0.6)
            composerBar
        }
        .background(CodeckTheme.card(scheme))
    }

    private var quickActionStrip: some View {
        HStack(spacing: 8) {
            HStack(spacing: 5) {
                Circle()
                    .fill(CodeckTheme.statusColor(executionState: session?.effectiveExecutionState ?? "idle", needsAttention: !sessionPending.isEmpty))
                    .frame(width: 7, height: 7)
                Text(statusMetaLabel)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            if canSendAgentMessage {
                Button {
                    Task { await triggerQuickAction(confirm: false) }
                } label: {
                    HStack(spacing: 3) {
                        Text("?")
                            .font(.caption.weight(.heavy).monospaced())
                        Text("问进度")
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(CodeckTheme.elevated(scheme), in: Capsule())
                    .overlay(Capsule().stroke(CodeckTheme.border(scheme), lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(store.isSendingMessage)
                .accessibilityLabel("询问 Agent 进度")

                Button {
                    Task { await triggerQuickAction(confirm: true) }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "checkmark")
                            .font(.caption2.weight(.bold))
                        Text("确认")
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(CodeckTheme.accent)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(CodeckTheme.accent.opacity(0.14), in: Capsule())
                    .overlay(Capsule().stroke(CodeckTheme.accent.opacity(0.35), lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(store.isSendingMessage)
                .accessibilityLabel("确认并继续推进")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
    }

    private var statusMetaLabel: String {
        let provider = CodeckTheme.providerName(session?.agent?.kind)
        let dirName = session?.effectiveCwd.map { URL(fileURLWithPath: $0).lastPathComponent }.flatMap { $0.isEmpty ? nil : $0 }
        let stateText: String
        if !sessionPending.isEmpty { stateText = "等待处理" }
        else if session?.effectiveExecutionState == "working" { stateText = "执行中" }
        else if session?.effectiveExecutionState == "background" { stateText = "后台运行" }
        else { stateText = "空闲" }
        return [provider, stateText, dirName].compactMap { $0 }.joined(separator: " · ")
    }

    private var composerBar: some View {
        VStack(spacing: 6) {
            if let speechErr = speech.errorMessage {
                Text(speechErr)
                    .font(.caption2)
                    .foregroundStyle(CodeckTheme.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14)
            }

            HStack(alignment: .bottom, spacing: 8) {
                Menu {
                    Button {
                        showPhotoPicker = true
                    } label: {
                        Label("照片或截图", systemImage: "photo")
                    }
                    Button {
                        showFileImporter = true
                    } label: {
                        Label("选择文件", systemImage: "doc")
                    }
                } label: {
                    if isUploading {
                        ProgressView().frame(width: 36, height: 36)
                    } else {
                        Image(systemName: "plus.circle.fill")
                            .font(.title2)
                            .foregroundStyle(.secondary)
                            .frame(width: 36, height: 36)
                    }
                }
                .disabled(isUploading)

                TextField("给 \(CodeckTheme.providerName(session?.agent?.kind)) 发消息…", text: $draft, axis: .vertical)
                    .lineLimit(1...6)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(CodeckTheme.elevated(scheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))

                Button {
                    let base = draft
                    speech.toggle { recognized in
                        draft = base.isEmpty ? recognized : "\(base) \(recognized)"
                    }
                } label: {
                    Image(systemName: speech.isRecording ? "mic.fill" : "mic")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(speech.isRecording ? .white : .secondary)
                        .frame(width: 36, height: 36)
                        .background(speech.isRecording ? CodeckTheme.accent : Color.clear, in: Circle())
                }

                if session?.effectiveExecutionState == "working" && draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Button {
                        showStopConfirm = true
                    } label: {
                        Image(systemName: "stop.fill")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(.white)
                            .frame(width: 36, height: 36)
                            .background(CodeckTheme.danger, in: Circle())
                    }
                } else {
                    Button {
                        Task { await sendDraft() }
                    } label: {
                        if store.isSendingMessage {
                            ProgressView().tint(.white).frame(width: 36, height: 36).background(CodeckTheme.accent, in: Circle())
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.body.weight(.bold))
                                .foregroundStyle(.white)
                                .frame(width: 36, height: 36)
                                .background(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? Color.secondary.opacity(0.3) : CodeckTheme.accent, in: Circle())
                        }
                    }
                    .disabled(store.isSendingMessage || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
    }

    // MARK: - Actions

    private func reloadCurrentThread() async {
        if let session {
            await store.loadThread(for: session)
        } else {
            await store.refreshSessions()
            if let loaded = store.sessions.first(where: { $0.name == sessionName }) {
                await store.loadThread(for: loaded)
            }
        }
    }

    private func triggerQuickAction(confirm: Bool) async {
        if !sessionPending.isEmpty {
            store.showNotice("当前会话有待你确认/回答的事项，请先在上方处理。")
            return
        }
        await quickSend(confirm ? CodeckStore.continuePrompt : CodeckStore.progressPrompt)
    }

    private func sendDraft() async {
        speech.stop()
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, let session else { return }
        do {
            try await store.sendMessage(to: session, text: text)
            draft = ""
        } catch {
            store.bannerError = error.localizedDescription
        }
    }

    private func quickSend(_ prompt: String) async {
        guard let session else { return }
        do {
            try await store.sendMessage(to: session, text: prompt)
            store.showNotice("已发送指令。")
        } catch {
            store.bannerError = error.localizedDescription
        }
    }

    private func handoffCurrent() async {
        do {
            let next = try await store.api.handoffSession(name: sessionName)
            store.showNotice("已原地重置交接：\(next)")
            await store.refreshSessions()
            await reloadCurrentThread()
        } catch {
            store.bannerError = error.localizedDescription
        }
    }

    private func uploadPhoto(_ item: PhotosPickerItem) async {
        isUploading = true
        defer { isUploading = false }
        do {
            guard let data = try await item.loadTransferable(type: Data.self) else { return }
            let path = try await store.api.uploadAttachment(data: data, fileName: "ios-photo-\(Int(Date().timeIntervalSince1970)).jpg", contentType: "image/jpeg")
            draft = draft.isEmpty ? "'\(path)' " : "\(draft)\n'\(path)' "
            store.showNotice("图片已上传并插入路径。")
        } catch {
            store.bannerError = "上传失败：\(error.localizedDescription)"
        }
    }

    private func uploadFile(url: URL) async {
        isUploading = true
        defer { isUploading = false }
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        do {
            let data = try Data(contentsOf: url)
            let path = try await store.api.uploadAttachment(data: data, fileName: url.lastPathComponent, contentType: "application/octet-stream")
            draft = draft.isEmpty ? "'\(path)' " : "\(draft)\n'\(path)' "
            store.showNotice("文件已上传并插入路径。")
        } catch {
            store.bannerError = "文件上传失败：\(error.localizedDescription)"
        }
    }
}

// MARK: - Turn Section & Remote-Style Cards

private struct TurnSectionView: View {
    let turn: ChatTurn
    @State private var copiedTurn = false

    private var visibleAgentMessages: [ChatItem] {
        turn.items.filter { $0.type == "agentMessage" && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    private var combinedTurnOutput: String {
        visibleAgentMessages.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }.joined(separator: "\n\n")
    }

    var body: some View {
        let multipleOutputs = visibleAgentMessages.count > 1
        VStack(alignment: .leading, spacing: 12) {
            ForEach(turn.items) { item in
                ChatItemBubble(item: item, showPerItemCopy: multipleOutputs)
            }

            if let err = turn.error, !err.isEmpty {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(CodeckTheme.danger)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(CodeckTheme.danger.opacity(0.1), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(CodeckTheme.danger.opacity(0.28), lineWidth: 1))
            }

            if !combinedTurnOutput.isEmpty {
                HStack(spacing: 10) {
                    Button {
                        UIPasteboard.general.string = combinedTurnOutput
                        copiedTurn = true
                        Task {
                            try? await Task.sleep(nanoseconds: 1_500_000_000)
                            copiedTurn = false
                        }
                    } label: {
                        Label(copiedTurn ? "已复制" : (multipleOutputs ? "复制整轮" : "复制输出"), systemImage: copiedTurn ? "checkmark" : "doc.on.doc")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(copiedTurn ? CodeckTheme.success : .secondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                    }
                    .buttonStyle(.plain)

                    if turn.status == "inProgress" || turn.status == "working" {
                        HStack(spacing: 5) {
                            ProgressView().controlSize(.mini)
                            Text("输出中…")
                                .font(.caption2)
                                .foregroundStyle(CodeckTheme.warning)
                        }
                    }
                    Spacer()
                }
                .padding(.top, -4)
            }
        }
    }
}

private struct TerminalActivityCard: View {
    let isWorking: Bool
    let activityText: String?
    let liveOutput: String?
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if isWorking {
                HStack(spacing: 7) {
                    ProgressView().controlSize(.small).tint(CodeckTheme.warning)
                    Text((activityText?.isEmpty == false ? activityText! : "Agent 正在执行中…"))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(CodeckTheme.warning)
                        .lineLimit(2)
                    Spacer()
                }
            }
            if let live = liveOutput, !live.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    if !isWorking {
                        Label("终端实时输出", systemImage: "terminal")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                    ScrollView([.horizontal, .vertical], showsIndicators: true) {
                        Text(live)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(scheme == .dark ? Color(red: 0.835, green: 0.816, blue: 0.800) : .primary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: 200)
                    .padding(10)
                    .background(
                        scheme == .dark ? Color(red: 0.055, green: 0.055, blue: 0.063) : CodeckTheme.elevated(scheme),
                        in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                    )
                    .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(CodeckTheme.border(scheme), lineWidth: 1))
                }
            }
        }
        .padding(13)
        .background(
            isWorking ? CodeckTheme.warning.opacity(0.08) : CodeckTheme.card(scheme),
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(isWorking ? CodeckTheme.warning.opacity(0.25) : CodeckTheme.border(scheme), lineWidth: 1)
        )
    }
}

private struct CheckpointStrip: View {
    let checkpoint: SessionCheckpoint

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let current = checkpoint.progress?.current, !current.isEmpty {
                Label(current, systemImage: "flag.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CodeckTheme.accent)
            }
            if let next = checkpoint.progress?.next, !next.isEmpty {
                Text("下一步：\(next)")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .codeckCard()
    }
}

private struct InlinePendingBanner: View {
    let item: PendingInteraction
    let onRespond: (String?, String?) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(item.label ?? "等待你处理", systemImage: "exclamationmark.bubble.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(CodeckTheme.warning)
            Text(item.text)
                .font(.footnote)
            if item.actionable == true && item.kind == "approval" {
                HStack(spacing: 8) {
                    Button("允许") { onRespond("accept", nil) }.buttonStyle(.borderedProminent).controlSize(.small)
                    Button("拒绝") { onRespond("decline", nil) }.buttonStyle(.bordered).controlSize(.small)
                }
            } else if item.actionable == true, let opts = item.options, !opts.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(opts, id: \.self) { opt in
                            Button(opt) { onRespond(nil, opt) }.buttonStyle(.bordered).controlSize(.small)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .codeckCard()
    }
}

private struct ChatItemBubble: View {
    let item: ChatItem
    let showPerItemCopy: Bool
    @Environment(\.colorScheme) private var scheme
    @State private var copied = false
    @State private var expandedUserMessage = false
    @State private var toolExpanded = false

    private static let userMessageCollapseThreshold = 600

    var body: some View {
        switch item.type {
        case "userMessage":
            let clean = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty {
                let isLong = clean.count > Self.userMessageCollapseThreshold
                let displayText = (isLong && !expandedUserMessage)
                    ? String(clean.prefix(Self.userMessageCollapseThreshold)) + "…"
                    : clean
                let bubbleShape = UnevenRoundedRectangle(
                    topLeadingRadius: 18,
                    bottomLeadingRadius: 18,
                    bottomTrailingRadius: 5,
                    topTrailingRadius: 18,
                    style: .continuous
                )
                HStack {
                    Spacer(minLength: 48)
                    VStack(alignment: .leading, spacing: 6) {
                        Text(displayText)
                            .font(.system(size: 14.5))
                            .lineSpacing(4)
                            .foregroundStyle(scheme == .dark ? Color(red: 1.0, green: 0.969, blue: 0.953) : .primary)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)

                        if isLong {
                            Button {
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    expandedUserMessage.toggle()
                                }
                            } label: {
                                Text(expandedUserMessage ? "收起" : "展开全文（\(clean.count) 字）")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(CodeckTheme.accent)
                            }
                            .buttonStyle(.plain)
                        }

                        if let delivery = item.deliveryStatus {
                            Text(delivery)
                                .font(.caption2)
                                .foregroundStyle(scheme == .dark ? Color(red: 0.941, green: 0.788, blue: 0.725) : .secondary)
                        }
                    }
                    .padding(.horizontal, 15)
                    .padding(.vertical, 11)
                    .background(
                        LinearGradient(
                            colors: scheme == .dark
                                ? [CodeckTheme.accent.opacity(0.20), CodeckTheme.accent.opacity(0.11)]
                                : [CodeckTheme.accent.opacity(0.15), CodeckTheme.accent.opacity(0.08)],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        ),
                        in: bubbleShape
                    )
                    .overlay(
                        bubbleShape.stroke(CodeckTheme.accent.opacity(0.32), lineWidth: 1)
                    )
                    .shadow(color: .black.opacity(scheme == .dark ? 0.14 : 0.05), radius: 10, y: 4)
                }
            }

        case "agentMessage":
            if !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    MarkdownMessageView(text: item.text)
                        .foregroundStyle(scheme == .dark ? Color(red: 0.922, green: 0.910, blue: 0.898) : .primary)

                    if showPerItemCopy {
                        HStack {
                            Button {
                                UIPasteboard.general.string = item.text
                                copied = true
                                Task {
                                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                                    copied = false
                                }
                            } label: {
                                Label(copied ? "已复制" : "复制此段", systemImage: copied ? "checkmark" : "doc.on.doc")
                                    .font(.caption2)
                                    .foregroundStyle(copied ? CodeckTheme.success : .secondary)
                            }
                            .buttonStyle(.plain)
                            Spacer()
                        }
                    }
                }
            }

        case "agentError":
            Text(item.text)
                .font(.caption)
                .foregroundStyle(CodeckTheme.danger)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(CodeckTheme.danger.opacity(0.1), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(CodeckTheme.danger.opacity(0.28), lineWidth: 1))

        case "terminalOutput":
            remoteToolCard(
                icon: "terminal",
                iconColor: CodeckTheme.accent,
                title: "终端输出快照",
                status: nil,
                detail: item.text
            )

        default:
            remoteToolCard(
                icon: toolIcon(item.type),
                iconColor: toolColor(item.type),
                title: item.title ?? item.type,
                status: item.status,
                detail: item.detailBody
            )
        }
    }

    @ViewBuilder
    private func remoteToolCard(icon: String, iconColor: Color, title: String, status: String?, detail: String?) -> some View {
        let hasDetail = !(detail ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        VStack(alignment: .leading, spacing: 0) {
            Button {
                guard hasDetail else { return }
                withAnimation(.easeInOut(duration: 0.16)) {
                    toolExpanded.toggle()
                }
            } label: {
                HStack(spacing: 9) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(iconColor.opacity(scheme == .dark ? 0.16 : 0.12))
                        Image(systemName: icon)
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(iconColor)
                    }
                    .frame(width: 24, height: 24)

                    Text(title)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if let status, !status.isEmpty {
                        Text(status)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(statusColor(status))
                    }

                    if hasDetail {
                        Image(systemName: toolExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if toolExpanded, let detail, hasDetail {
                Divider()
                ScrollView([.horizontal, .vertical], showsIndicators: true) {
                    Text(detail)
                        .font(.system(size: 11, design: .monospaced))
                        .lineSpacing(3)
                        .foregroundStyle(scheme == .dark ? Color(red: 0.741, green: 0.722, blue: 0.706) : .secondary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 260)
                .padding(12)
                .background(scheme == .dark ? Color(red: 0.055, green: 0.055, blue: 0.063) : CodeckTheme.elevated(scheme))
            }
        }
        .background(CodeckTheme.card(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(toolExpanded ? CodeckTheme.accent.opacity(0.3) : CodeckTheme.border(scheme), lineWidth: 1)
        )
    }

    private func statusColor(_ status: String) -> Color {
        switch status.lowercased() {
        case "running", "inprogress", "working": return CodeckTheme.warning
        case "failed", "error": return CodeckTheme.danger
        default: return .secondary
        }
    }

    private func toolIcon(_ type: String) -> String {
        switch type {
        case "reasoning": return "brain"
        case "commandExecution": return "terminal"
        case "fileChange": return "doc.badge.gearshape"
        case "webSearch": return "magnifyingglass"
        case "plan": return "checklist"
        default: return "wrench.and.screwdriver"
        }
    }

    private func toolColor(_ type: String) -> Color {
        switch type {
        case "reasoning": return Color(red: 0.741, green: 0.612, blue: 1.0) // #BD9CFF
        case "fileChange": return Color(red: 0.475, green: 0.788, blue: 1.0) // #79C9FF
        case "commandExecution": return CodeckTheme.accent
        default: return .secondary
        }
    }
}
