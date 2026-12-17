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
            composerArea
        }
        .background(CodeckTheme.conversationSurface(scheme).ignoresSafeArea())
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 2) {
                    Text(session?.displayTitle ?? sessionName)
                        .font(CodeckTheme.ui(15, weight: .semibold))
                        .foregroundStyle(CodeckTheme.ink(scheme))
                        .lineLimit(1)
                    HStack(spacing: 5) {
                        Text(CodeckTheme.providerGlyph(session?.agent?.kind))
                            .font(CodeckTheme.courier(10, bold: true))
                            .foregroundStyle(CodeckTheme.accentText(scheme))
                        Circle()
                            .fill(CodeckTheme.subtle(scheme).opacity(0.6))
                            .frame(width: 3, height: 3)
                        Text(CodeckTheme.providerName(session?.agent?.kind))
                            .font(CodeckTheme.ui(10))
                            .foregroundStyle(CodeckTheme.subtle(scheme))
                            .lineLimit(1)
                    }
                }
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    showTerminalSheet = true
                } label: {
                    Image(systemName: "terminal")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CodeckTheme.ink(scheme))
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
                    Image(systemName: "ellipsis")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CodeckTheme.ink(scheme))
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

    // MARK: - Transcript (faithful to public/remote.css)

    private var transcriptArea: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 26) {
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
                            HStack {
                                Spacer()
                                Button {
                                    Task { await store.loadEarlierHistory(for: session) }
                                } label: {
                                    HStack(spacing: 6) {
                                        if isLoadingHistory {
                                            ProgressView().controlSize(.mini)
                                        }
                                        Text(isLoadingHistory ? "正在加载更早历史…" : "加载更早的对话历史")
                                            .font(CodeckTheme.ui(13))
                                    }
                                    .foregroundStyle(CodeckTheme.muted(scheme))
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 6)
                                    .overlay(Capsule().stroke(CodeckTheme.border(scheme), lineWidth: 1))
                                }
                                .buttonStyle(.plain)
                                .disabled(isLoadingHistory)
                                Spacer()
                            }
                        }

                        if let err = thread.historyError, !err.isEmpty {
                            Text("历史读取异常：\(err)")
                                .font(CodeckTheme.ui(12))
                                .foregroundStyle(CodeckTheme.dangerColor(scheme))
                                .padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(CodeckTheme.dangerColor(scheme).opacity(0.08), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(CodeckTheme.dangerColor(scheme).opacity(0.25), lineWidth: 1))
                        }

                        if thread.turns.isEmpty && (thread.livePaneOutput ?? "").isEmpty {
                            VStack(spacing: 10) {
                                Text(CodeckTheme.providerGlyph(session?.agent?.kind))
                                    .font(CodeckTheme.courier(26, bold: true))
                                    .foregroundStyle(CodeckTheme.accentText(scheme))
                                Text("已连接到 \(sessionName)")
                                    .font(CodeckTheme.ui(15, weight: .semibold))
                                    .foregroundStyle(CodeckTheme.ink(scheme))
                                Text(session?.agent == nil ? "这是一个 Shell 终端会话，点击右上角终端图标直接操作。" : "在下方发送消息，或点右上角切到完整终端模式。")
                                    .font(CodeckTheme.ui(13))
                                    .foregroundStyle(CodeckTheme.muted(scheme))
                                    .multilineTextAlignment(.center)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 52)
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
                                .font(CodeckTheme.ui(13))
                                .foregroundStyle(CodeckTheme.muted(scheme))
                        }
                        .frame(maxWidth: .infinity, minHeight: 240)
                    } else {
                        VStack(spacing: 12) {
                            Image(systemName: "arrow.triangle.2.circlepath.circle")
                                .font(.title)
                                .foregroundStyle(CodeckTheme.accentColor(scheme))
                            Text(loadError ?? "暂未获取到对话记录")
                                .font(CodeckTheme.ui(13))
                                .foregroundStyle(CodeckTheme.muted(scheme))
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
                .padding(.horizontal, 18)
                .padding(.top, 20)
                .padding(.bottom, 10)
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

    // MARK: - Remote-style Floating Composer & Circular ? / ✓ Buttons

    private var composerArea: some View {
        VStack(spacing: 6) {
            composerMetaBar
            floatingComposerPill
        }
        .padding(.horizontal, 10)
        .padding(.top, 4)
        .padding(.bottom, 10)
        .background(
            LinearGradient(
                colors: [
                    CodeckTheme.conversationSurface(scheme).opacity(0.0),
                    CodeckTheme.conversationSurface(scheme),
                ],
                startPoint: .top,
                endPoint: .center
            )
        )
    }

    private var composerMetaBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                PresenceDot(
                    color: CodeckTheme.statusColor(
                        executionState: session?.effectiveExecutionState ?? "idle",
                        needsAttention: !sessionPending.isEmpty,
                        scheme: scheme
                    ),
                    size: 6.5
                )
                Text(statusMetaLabel)
                    .font(CodeckTheme.ui(11.5))
                    .foregroundStyle(CodeckTheme.muted(scheme))
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            if canSendAgentMessage {
                HStack(spacing: 2) {
                    Button {
                        Task { await triggerQuickAction(confirm: false) }
                    } label: {
                        Text("?")
                            .font(CodeckTheme.ui(12, weight: .semibold))
                            .foregroundStyle(CodeckTheme.muted(scheme))
                            .frame(width: 22, height: 22)
                            .overlay(Circle().stroke(CodeckTheme.muted(scheme), lineWidth: 1.5))
                            .frame(width: 38, height: 34)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(store.isSendingMessage)
                    .opacity(store.isSendingMessage ? 0.42 : 1)
                    .accessibilityLabel("询问 Agent 进度")

                    Button {
                        Task { await triggerQuickAction(confirm: true) }
                    } label: {
                        Image(systemName: "checkmark")
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(CodeckTheme.muted(scheme))
                            .frame(width: 22, height: 22)
                            .overlay(Circle().stroke(CodeckTheme.muted(scheme), lineWidth: 1.5))
                            .frame(width: 38, height: 34)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(store.isSendingMessage)
                    .opacity(store.isSendingMessage ? 0.42 : 1)
                    .accessibilityLabel("确认并继续推进")
                }
            }
        }
        .padding(.horizontal, 8)
    }

    private var statusMetaLabel: String {
        if !sessionPending.isEmpty { return "等待你的处理" }
        switch session?.effectiveExecutionState {
        case "working": return "正在执行"
        case "background": return "后台运行中"
        default: return "就绪"
        }
    }

    private var floatingComposerPill: some View {
        let radius: CGFloat = scheme == .dark ? 18 : 26
        let hasText = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(spacing: 4) {
            if let speechErr = speech.errorMessage {
                Text(speechErr)
                    .font(CodeckTheme.ui(11))
                    .foregroundStyle(CodeckTheme.dangerColor(scheme))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10)
            }

            HStack(alignment: .bottom, spacing: 4) {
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
                        ProgressView().frame(width: 40, height: 40)
                    } else {
                        Image(systemName: "plus")
                            .font(.system(size: 19, weight: .light))
                            .foregroundStyle(scheme == .dark ? CodeckTheme.muted(scheme) : CodeckTheme.ink(scheme))
                            .frame(width: 40, height: 40)
                    }
                }
                .disabled(isUploading)

                TextField("给 \(CodeckTheme.providerName(session?.agent?.kind)) 发消息…", text: $draft, axis: .vertical)
                    .font(CodeckTheme.ui(15))
                    .foregroundStyle(CodeckTheme.ink(scheme))
                    .lineLimit(1...6)
                    .padding(.vertical, 9)
                    .padding(.horizontal, 4)

                Button {
                    let base = draft
                    speech.toggle { recognized in
                        draft = base.isEmpty ? recognized : "\(base) \(recognized)"
                    }
                } label: {
                    Image(systemName: speech.isRecording ? "mic.fill" : "mic")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(speech.isRecording ? CodeckTheme.accentColor(scheme) : (scheme == .dark ? CodeckTheme.muted(scheme) : CodeckTheme.ink(scheme)))
                        .frame(width: 40, height: 40)
                        .background(
                            speech.isRecording ? CodeckTheme.accentSoft(scheme) : Color.clear,
                            in: RoundedRectangle(cornerRadius: 13, style: .continuous)
                        )
                }

                if session?.effectiveExecutionState == "working" && !hasText {
                    Button {
                        showStopConfirm = true
                    } label: {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 12, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(width: 40, height: 40)
                            .background(CodeckTheme.accentColor(scheme), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                    }
                } else {
                    Button {
                        Task { await sendDraft() }
                    } label: {
                        if store.isSendingMessage {
                            ProgressView()
                                .tint(.white)
                                .frame(width: 40, height: 40)
                                .background(CodeckTheme.accentColor(scheme), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(hasText ? .white : CodeckTheme.subtle(scheme))
                                .frame(width: 40, height: 40)
                                .background(
                                    hasText
                                        ? CodeckTheme.accentColor(scheme)
                                        : (scheme == .dark ? Color.white.opacity(0.08) : Color(red: 0.910, green: 0.910, blue: 0.918)),
                                    in: RoundedRectangle(cornerRadius: 13, style: .continuous)
                                )
                        }
                    }
                    .disabled(store.isSendingMessage || !hasText)
                }
            }
            .padding(6)
            .background(
                CodeckTheme.composerSurface(scheme),
                in: RoundedRectangle(cornerRadius: radius, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .stroke(scheme == .dark ? CodeckTheme.borderStrong(scheme) : Color.black.opacity(0.08), lineWidth: 1)
            )
            .shadow(color: .black.opacity(scheme == .dark ? 0.24 : 0.08), radius: 16, y: 6)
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

// MARK: - Turn Section & Remote-Faithful Cards

private struct TurnSectionView: View {
    let turn: ChatTurn
    @Environment(\.colorScheme) private var scheme
    @State private var copiedTurn = false

    private var visibleAgentMessages: [ChatItem] {
        turn.items.filter { $0.type == "agentMessage" && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    private var combinedTurnOutput: String {
        visibleAgentMessages.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }.joined(separator: "\n\n")
    }

    var body: some View {
        let multipleOutputs = visibleAgentMessages.count > 1
        VStack(alignment: .leading, spacing: 13) {
            ForEach(turn.items) { item in
                ChatItemBubble(item: item, showPerItemCopy: multipleOutputs)
            }

            if let err = turn.error, !err.isEmpty {
                Text(err)
                    .font(CodeckTheme.ui(12))
                    .foregroundStyle(CodeckTheme.dangerColor(scheme))
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(CodeckTheme.dangerColor(scheme).opacity(0.08), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(CodeckTheme.dangerColor(scheme).opacity(0.24), lineWidth: 1))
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
                        Text(copiedTurn ? "已复制" : (multipleOutputs ? "复制整轮" : "复制输出"))
                            .font(CodeckTheme.ui(12))
                            .foregroundStyle(copiedTurn ? CodeckTheme.successColor(scheme) : CodeckTheme.muted(scheme))
                            .padding(.vertical, 6)
                            .padding(.horizontal, 4)
                    }
                    .buttonStyle(.plain)

                    if turn.status == "inProgress" || turn.status == "working" {
                        HStack(spacing: 5) {
                            ProgressView().controlSize(.mini)
                            Text("输出中…")
                                .font(CodeckTheme.ui(11))
                                .foregroundStyle(CodeckTheme.warningColor(scheme))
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
        let corner: CGFloat = scheme == .dark ? 12 : 18
        VStack(alignment: .leading, spacing: 8) {
            if isWorking {
                HStack(spacing: 7) {
                    ProgressView().controlSize(.mini).tint(CodeckTheme.warningColor(scheme))
                    Text((activityText?.isEmpty == false ? activityText! : "Agent 正在执行中…"))
                        .font(CodeckTheme.ui(12))
                        .foregroundStyle(CodeckTheme.warningColor(scheme))
                        .lineLimit(2)
                    Spacer()
                }
            }
            if let live = liveOutput, !live.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    if !isWorking {
                        Text("终端实时输出")
                            .font(CodeckTheme.ui(11))
                            .foregroundStyle(CodeckTheme.subtle(scheme))
                    }
                    ScrollView([.horizontal, .vertical], showsIndicators: true) {
                        Text(live)
                            .font(CodeckTheme.courier(11))
                            .lineSpacing(3.5)
                            .foregroundStyle(scheme == .dark ? Color(red: 0.835, green: 0.816, blue: 0.800) : Color(red: 0.125, green: 0.125, blue: 0.125))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: 200)
                    .padding(10)
                    .background(CodeckTheme.codeSurface(scheme), in: RoundedRectangle(cornerRadius: scheme == .dark ? 9 : 14, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: scheme == .dark ? 9 : 14, style: .continuous).stroke(CodeckTheme.border(scheme), lineWidth: 1))
                }
            }
        }
        .padding(13)
        .background(
            scheme == .dark
                ? (isWorking ? CodeckTheme.warningDarkBg : Color.white.opacity(0.04))
                : CodeckTheme.card(scheme),
            in: RoundedRectangle(cornerRadius: corner, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: corner, style: .continuous)
                .stroke(
                    scheme == .dark && isWorking ? CodeckTheme.warningColor(scheme).opacity(0.20) : CodeckTheme.border(scheme),
                    lineWidth: 1
                )
        )
    }
}

private extension CodeckTheme {
    static let warningDarkBg = Color(red: 1.0, green: 0.820, blue: 0.357).opacity(0.06)
}

private struct CheckpointStrip: View {
    let checkpoint: SessionCheckpoint
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let current = checkpoint.progress?.current, !current.isEmpty {
                Label(current, systemImage: "flag.fill")
                    .font(CodeckTheme.ui(12, weight: .semibold))
                    .foregroundStyle(CodeckTheme.accentText(scheme))
            }
            if let next = checkpoint.progress?.next, !next.isEmpty {
                Text("下一步：\(next)")
                    .font(CodeckTheme.ui(11.5))
                    .foregroundStyle(CodeckTheme.muted(scheme))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .codeckCard()
    }
}

private struct InlinePendingBanner: View {
    let item: PendingInteraction
    let onRespond: (String?, String?) -> Void
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(item.label ?? "等待你处理", systemImage: "exclamationmark.bubble.fill")
                .font(CodeckTheme.ui(12, weight: .semibold))
                .foregroundStyle(CodeckTheme.warningColor(scheme))
            Text(item.text)
                .font(CodeckTheme.ui(13))
                .foregroundStyle(CodeckTheme.ink(scheme))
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
                    Spacer(minLength: 42)
                    VStack(alignment: .leading, spacing: 6) {
                        Text(displayText)
                            .font(CodeckTheme.courier(14))
                            .lineSpacing(4.5)
                            .foregroundStyle(scheme == .dark ? Color(red: 1.0, green: 0.969, blue: 0.953) : CodeckTheme.ink(scheme))
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)

                        if isLong {
                            Button {
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    expandedUserMessage.toggle()
                                }
                            } label: {
                                Text(expandedUserMessage ? "收起" : "展开全文（\(clean.count) 字）")
                                    .font(CodeckTheme.ui(11.5, weight: .semibold))
                                    .foregroundStyle(CodeckTheme.accentText(scheme))
                            }
                            .buttonStyle(.plain)
                        }

                        if let delivery = item.deliveryStatus {
                            Text(delivery)
                                .font(CodeckTheme.ui(12))
                                .foregroundStyle(scheme == .dark ? Color(red: 0.941, green: 0.788, blue: 0.725) : Color(red: 0.486, green: 0.251, blue: 0.149))
                        }
                    }
                    .padding(.horizontal, 15)
                    .padding(.vertical, 12)
                    .background {
                        if scheme == .dark {
                            LinearGradient(
                                colors: [CodeckTheme.accentDark.opacity(0.16), CodeckTheme.accentDark.opacity(0.10)],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                            .clipShape(bubbleShape)
                        } else {
                            // Exact light-mode Remote bubble: #F4F4F4 neutral surface, zero heavy shadow
                            Color(red: 0.957, green: 0.957, blue: 0.957)
                                .clipShape(bubbleShape)
                        }
                    }
                    .overlay(
                        bubbleShape.stroke(
                            scheme == .dark ? Color(red: 1.0, green: 0.549, blue: 0.388).opacity(0.25) : Color.black.opacity(0.05),
                            lineWidth: 1
                        )
                    )
                    .shadow(color: scheme == .dark ? .black.opacity(0.10) : .clear, radius: 10, y: 4)
                }
            }

        case "agentMessage":
            if !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    MarkdownMessageView(text: item.text)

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
                                Text(copied ? "已复制" : "复制此段")
                                    .font(CodeckTheme.ui(12))
                                    .foregroundStyle(copied ? CodeckTheme.successColor(scheme) : CodeckTheme.muted(scheme))
                            }
                            .buttonStyle(.plain)
                            Spacer()
                        }
                    }
                }
            }

        case "agentError":
            Text(item.text)
                .font(CodeckTheme.ui(12))
                .foregroundStyle(CodeckTheme.dangerColor(scheme))
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(CodeckTheme.dangerColor(scheme).opacity(0.08), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(CodeckTheme.dangerColor(scheme).opacity(0.24), lineWidth: 1))

        case "terminalOutput":
            remoteToolCard(
                icon: "terminal",
                iconColor: CodeckTheme.muted(scheme),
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
        let radius: CGFloat = scheme == .dark ? 12 : 18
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
                            .fill(scheme == .dark ? Color.white.opacity(0.06) : Color.white)
                            .overlay(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .stroke(scheme == .dark ? Color.clear : Color.black.opacity(0.05), lineWidth: 1)
                            )
                        Image(systemName: icon)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(iconColor)
                    }
                    .frame(width: 24, height: 24)

                    Text(title)
                        .font(CodeckTheme.ui(12, weight: .semibold))
                        .foregroundStyle(CodeckTheme.ink(scheme))
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if let status, !status.isEmpty {
                        Text(status)
                            .font(CodeckTheme.ui(10))
                            .foregroundStyle(statusColor(status))
                    }

                    if hasDetail {
                        Image(systemName: toolExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(CodeckTheme.subtle(scheme))
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if toolExpanded, let detail, hasDetail {
                Rectangle()
                    .fill(CodeckTheme.border(scheme))
                    .frame(height: 1)
                ScrollView([.horizontal, .vertical], showsIndicators: true) {
                    Text(detail)
                        .font(CodeckTheme.courier(11))
                        .lineSpacing(3.5)
                        .foregroundStyle(scheme == .dark ? Color(red: 0.741, green: 0.722, blue: 0.706) : Color(red: 0.125, green: 0.125, blue: 0.125))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 260)
                .padding(12)
                .background(CodeckTheme.codeSurface(scheme))
            }
        }
        .background(
            scheme == .dark ? Color.white.opacity(0.04) : CodeckTheme.card(scheme),
            in: RoundedRectangle(cornerRadius: radius, style: .continuous)
        )
        .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .stroke(toolExpanded ? CodeckTheme.borderStrong(scheme) : CodeckTheme.border(scheme), lineWidth: 1)
        )
    }

    private func statusColor(_ status: String) -> Color {
        switch status.lowercased() {
        case "running", "inprogress", "working": return CodeckTheme.warningColor(scheme)
        case "failed", "error": return CodeckTheme.dangerColor(scheme)
        default: return CodeckTheme.subtle(scheme)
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
        case "reasoning": return CodeckTheme.reasoningColor(scheme)
        case "fileChange": return CodeckTheme.fileColor(scheme)
        case "commandExecution": return CodeckTheme.accentText(scheme)
        default: return CodeckTheme.muted(scheme)
        }
    }
}
