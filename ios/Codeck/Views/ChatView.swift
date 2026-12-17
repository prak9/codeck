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
    @StateObject private var speech = SpeechDictation()

    private var session: CodeckSession? {
        store.sessions.first { $0.name == sessionName }
    }

    private var sessionPending: [PendingInteraction] {
        (store.inbox?.todos.interactions ?? []).filter { $0.target.session == sessionName }
    }

    var body: some View {
        VStack(spacing: 0) {
            transcriptArea
            Divider()
            composerBar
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
                        Task { await quickSend("请先只读核对最新工作记录，简述当前目标、已完成进展、卡点和下一步验证计划。") }
                    } label: {
                        Label("询问 Agent 进度", systemImage: "questionmark.circle")
                    }
                    Button {
                        Task { await quickSend("确认当前方案，请继续推进完成并验证。") }
                    } label: {
                        Label("确认并继续推进", systemImage: "checkmark.circle")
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
            if let session {
                await store.loadThread(for: session)
            } else {
                await store.refreshSessions()
                if let loaded = store.sessions.first(where: { $0.name == sessionName }) {
                    await store.loadThread(for: loaded)
                }
            }
        }
        .onDisappear {
            speech.stop()
        }
    }

    // MARK: - Transcript

    private var transcriptArea: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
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
                                    if let session { await store.loadThread(for: session) }
                                } catch {
                                    store.bannerError = error.localizedDescription
                                }
                            }
                        }
                    }

                    if store.isLoadingThread && (store.activeThread?.turns.isEmpty ?? true) {
                        ProgressView("正在加载对话记录…")
                            .frame(maxWidth: .infinity, minHeight: 160)
                    } else if let thread = store.activeThread {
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
                            ForEach(turn.items) { item in
                                ChatItemBubble(item: item)
                            }
                            if let err = turn.error, !err.isEmpty {
                                Text(err)
                                    .font(.footnote)
                                    .foregroundStyle(CodeckTheme.danger)
                                    .padding(12)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(CodeckTheme.danger.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
                            }
                        }

                        if let live = thread.livePaneOutput, !live.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack {
                                    Label("终端实时输出", systemImage: "waveform")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(CodeckTheme.warning)
                                    Spacer()
                                }
                                ScrollView(.horizontal, showsIndicators: false) {
                                    Text(live)
                                        .font(.system(size: 11, design: .monospaced))
                                        .textSelection(.enabled)
                                }
                            }
                            .codeckCard()
                        }
                    }

                    Color.clear.frame(height: 4).id("chat-bottom")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            .refreshable {
                await store.refreshSessions()
                if let session { await store.loadThread(for: session) }
            }
            .onChange(of: store.activeThread?.turns.count) { _, _ in
                withAnimation(.easeOut(duration: 0.2)) {
                    proxy.scrollTo("chat-bottom", anchor: .bottom)
                }
            }
        }
    }

    // MARK: - Composer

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
        .background(CodeckTheme.card(scheme))
    }

    // MARK: - Actions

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
            if let s = store.sessions.first(where: { $0.name == sessionName }) {
                await store.loadThread(for: s)
            }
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

// MARK: - Message Bubbles & Cards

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
                HStack(spacing: 8) {
                    ForEach(opts, id: \.self) { opt in
                        Button(opt) { onRespond(nil, opt) }.buttonStyle(.bordered).controlSize(.small)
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
    @Environment(\.colorScheme) private var scheme
    @State private var copied = false

    var body: some View {
        switch item.type {
        case "userMessage":
            HStack {
                Spacer(minLength: 44)
                VStack(alignment: .trailing, spacing: 4) {
                    Text(item.text)
                        .font(.callout)
                        .foregroundStyle(.primary)
                        .textSelection(.enabled)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(CodeckTheme.accent.opacity(scheme == .dark ? 0.24 : 0.14), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .stroke(CodeckTheme.accent.opacity(0.32), lineWidth: 1)
                        )
                    if let delivery = item.deliveryStatus {
                        Text(delivery)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
            }

        case "agentMessage":
            if !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    MarkdownTextView(text: item.text)
                    HStack {
                        Button {
                            UIPasteboard.general.string = item.text
                            copied = true
                            Task {
                                try? await Task.sleep(nanoseconds: 1_500_000_000)
                                copied = false
                            }
                        } label: {
                            Label(copied ? "已复制" : "复制回复", systemImage: copied ? "checkmark" : "doc.on.doc")
                                .font(.caption2)
                                .foregroundStyle(copied ? CodeckTheme.success : .secondary)
                        }
                        .buttonStyle(.plain)
                        Spacer()
                    }
                }
                .padding(.vertical, 2)
            }

        case "agentError":
            Text(item.text)
                .font(.footnote)
                .foregroundStyle(CodeckTheme.danger)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(CodeckTheme.danger.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))

        case "terminalOutput":
            DisclosureGroup {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(item.text)
                        .font(.system(size: 11, design: .monospaced))
                        .textSelection(.enabled)
                }
                .padding(.top, 6)
            } label: {
                Label("终端输出快照", systemImage: "terminal")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
            .codeckCard()

        default:
            DisclosureGroup {
                if let detail = item.detailBody, !detail.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(detail)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    .padding(.top, 6)
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: toolIcon(item.type))
                        .font(.caption)
                        .foregroundStyle(toolColor(item.type))
                    Text(item.title ?? item.type)
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                    Spacer()
                    if let status = item.status, !status.isEmpty {
                        Text(status)
                            .font(.caption2)
                            .foregroundStyle(status == "failed" ? CodeckTheme.danger : .secondary)
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(CodeckTheme.card(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(CodeckTheme.border(scheme), lineWidth: 1))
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
        case "reasoning": return .purple
        case "fileChange": return CodeckTheme.info
        case "commandExecution": return CodeckTheme.accent
        default: return .secondary
        }
    }
}

private struct MarkdownTextView: View {
    let text: String

    var body: some View {
        if let attributed = try? AttributedString(markdown: text, options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
            Text(attributed)
                .font(.callout)
                .lineSpacing(3)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            Text(text)
                .font(.callout)
                .lineSpacing(3)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
