import SwiftUI

struct InboxView: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.colorScheme) private var scheme

    @State private var updateFilter: UpdateFilter = .all
    @State private var todosExpanded = false
    @State private var updatesExpanded = false
    @State private var showDismissAllConfirm = false
    @State private var isDismissingAll = false
    @State private var showNewProposal = false
    @State private var prefillProposal: ProposalDraft?
    @State private var adjustingProposal: WorkstationProposal?
    @State private var busyId: String?

    enum UpdateFilter: String, CaseIterable, Identifiable {
        case all = "全部"
        case active = "进行中"
        case attention = "待关注"
        var id: String { rawValue }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    if store.hasAvailableUpdate, let rel = store.releaseInfo {
                        UpdateAvailableBanner(version: rel.version ?? "") {
                            store.selectedTab = .settings
                        }
                    }

                    if let inbox = store.inbox {
                        todosSection(inbox)
                        updatesSection(inbox)
                        if let recent = inbox.recentProposals, !recent.isEmpty {
                            recentSection(recent)
                        }
                    } else if store.isRefreshingInbox {
                        ProgressView("正在加载收件箱…")
                            .frame(maxWidth: .infinity, minHeight: 200)
                    } else {
                        ContentUnavailableView("暂未同步收件箱", systemImage: "tray", description: Text("下拉刷新即可获取最新待处理事项。"))
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .background(CodeckTheme.surface(scheme).ignoresSafeArea())
            .navigationTitle("Inbox")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    connectionBadge
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        prefillProposal = nil
                        showNewProposal = true
                    } label: {
                        Image(systemName: "plus.circle.fill")
                            .font(.title3)
                    }
                    .accessibilityLabel("新建提议任务")
                }
            }
            .refreshable {
                await store.refreshInbox()
                await store.refreshSessions()
            }
            .sheet(isPresented: $showNewProposal) {
                ProposalComposerSheet(initial: prefillProposal) {
                    showNewProposal = false
                    Task { await store.refreshInbox() }
                }
            }
            .sheet(item: $adjustingProposal) { proposal in
                AdjustDispatchSheet(proposal: proposal) {
                    adjustingProposal = nil
                    Task {
                        await store.refreshInbox()
                        await store.refreshSessions()
                    }
                }
            }
            .alert("忽略全部待处理事项？", isPresented: $showDismissAllConfirm) {
                Button("取消", role: .cancel) {}
                Button("全部忽略", role: .destructive) {
                    Task { await dismissAllPending() }
                }
            } message: {
                Text("将忽略当前所有待处理提议、夜间复盘提案与风控审批（含历史未处理复盘），不会影响正在运行的会话。")
            }
        }
    }

    private var connectionBadge: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(connectionDotColor)
                .frame(width: 8, height: 8)
            Text(connectionLabel)
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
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

    // MARK: - To-dos (collapsed by default)

    private func dismissibleCount(_ inbox: InboxSnapshot) -> Int {
        inbox.counts.proposals + inbox.counts.nightlyReviews + inbox.counts.approvals
    }

    private func todoCollapsedSummary(_ inbox: InboxSnapshot) -> String {
        if inbox.counts.todos == 0 { return "当前没有需要处理的事项" }
        var parts: [String] = []
        if inbox.counts.pending > 0 { parts.append("待回答 \(inbox.counts.pending)") }
        if inbox.counts.approvals > 0 { parts.append("审批 \(inbox.counts.approvals)") }
        if inbox.counts.proposals > 0 { parts.append("提议 \(inbox.counts.proposals)") }
        if inbox.counts.nightlyReviews > 0 { parts.append("复盘 \(inbox.counts.nightlyReviews)") }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func todosSection(_ inbox: InboxSnapshot) -> some View {
        let canDismissAll = dismissibleCount(inbox) > 0
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Button {
                    withAnimation(.easeInOut(duration: 0.2)) {
                        todosExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: todosExpanded ? "chevron.down" : "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 14)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text("待处理")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.primary)
                                PillBadge(
                                    text: "\(inbox.counts.todos)",
                                    color: inbox.counts.todos > 0 ? CodeckTheme.accent : CodeckTheme.success
                                )
                            }
                            if !todosExpanded {
                                Text(todoCollapsedSummary(inbox))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                        Spacer(minLength: 4)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if canDismissAll {
                    Button {
                        showDismissAllConfirm = true
                    } label: {
                        if isDismissingAll {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("全部忽略")
                                .font(.caption.weight(.semibold))
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isDismissingAll)
                }
            }
            .codeckCard()

            if todosExpanded {
                if inbox.counts.todos == 0 {
                    HStack(spacing: 12) {
                        Image(systemName: "checkmark.seal.fill")
                            .font(.title2)
                            .foregroundStyle(CodeckTheme.success)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("待办已清空")
                                .font(.subheadline.weight(.semibold))
                            Text("目前没有需要你批准、回答或决定的事项。")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                    }
                    .codeckCard()
                } else {
                    ForEach(inbox.todos.interactions) { item in
                        InteractionTodoCard(item: item, busy: busyId == item.id) { decision, answer in
                            Task { await resolveInteraction(item, decision: decision, answer: answer) }
                        } onOpenSession: {
                            store.openSessionInChat(name: item.target.session)
                        }
                    }

                    ForEach(inbox.todos.approvals) { apr in
                        ApprovalTodoCard(approval: apr, busy: busyId == apr.id) { decision in
                            Task { await resolveRiskApproval(apr, decision: decision) }
                        }
                    }

                    ForEach(inbox.todos.proposals) { prop in
                        ProposalTodoCard(
                            proposal: prop,
                            busy: busyId == prop.id,
                            onAccept: { Task { await acceptProposal(prop) } },
                            onAdjust: { adjustingProposal = prop },
                            onDismiss: { Task { await dismissProposal(prop) } }
                        )
                    }

                    ForEach(inbox.todos.nightlyReviews) { item in
                        NightlyReviewTodoCard(
                            item: item,
                            busy: busyId == item.id,
                            onConvert: {
                                prefillProposal = ProposalDraft(
                                    title: "落实复盘 \(item.proposalId)：\(item.displayTarget)",
                                    kind: "task",
                                    summary: item.displaySuggestion,
                                    prompt: "根据夜间复盘提案（\(item.date) \(item.proposalId)）：\n- 建议落点：\(item.displayTarget)\n- 证据：\(item.displayEvidence)\n- 建议：\(item.displaySuggestion)\n请核对目标文件并实施最小、可验证的改进。",
                                    evidence: "\(item.date) · \(item.displayEvidence)",
                                    source: "nightly_review",
                                    dedupeKey: "nightly:\(item.date):\(item.proposalId)",
                                    nightlyDate: item.date,
                                    nightlyId: item.proposalId
                                )
                                showNewProposal = true
                            },
                            onApprove: { Task { await decideNightly(item, status: "approved") } },
                            onReject: { Task { await decideNightly(item, status: "rejected") } }
                        )
                    }
                }
            }
        }
    }

    // MARK: - Updates (collapsed by default)

    private func updatesCollapsedSummary(_ inbox: InboxSnapshot) -> String {
        if inbox.updates.isEmpty { return "暂无运行中的会话" }
        let working = inbox.updates.filter { $0.executionState == "working" || $0.executionState == "background" }.count
        let attention = inbox.updates.filter { !$0.needsUser.isEmpty || $0.attentionKind != nil }.count
        var parts: [String] = []
        if working > 0 { parts.append("进行中 \(working)") }
        if attention > 0 { parts.append("待关注 \(attention)") }
        parts.append("共 \(inbox.updates.count) 个会话")
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func updatesSection(_ inbox: InboxSnapshot) -> some View {
        let filtered = inbox.updates.filter { u in
            switch updateFilter {
            case .all: return true
            case .active: return u.executionState == "working" || u.executionState == "background"
            case .attention: return !u.needsUser.isEmpty || u.attentionKind != nil
            }
        }

        VStack(alignment: .leading, spacing: 10) {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) {
                    updatesExpanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: updatesExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 14)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text("后台动态")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.primary)
                            PillBadge(text: "\(inbox.updates.count)", color: .secondary)
                        }
                        if !updatesExpanded {
                            Text(updatesCollapsedSummary(inbox))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .codeckCard()

            if updatesExpanded {
                Picker("筛选", selection: $updateFilter) {
                    ForEach(UpdateFilter.allCases) { f in
                        Text(f.rawValue).tag(f)
                    }
                }
                .pickerStyle(.segmented)

                if filtered.isEmpty {
                    Text(inbox.updates.isEmpty ? "暂无运行中的会话。" : "当前筛选下没有匹配的会话。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 20)
                        .codeckCard()
                } else {
                    VStack(spacing: 0) {
                        ForEach(Array(filtered.enumerated()), id: \.element.id) { index, update in
                            Button {
                                store.openSessionInChat(name: update.session)
                            } label: {
                                SessionUpdateRow(update: update)
                            }
                            .buttonStyle(.plain)
                            if index < filtered.count - 1 {
                                Divider().padding(.leading, 28)
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                    .background(CodeckTheme.card(scheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .stroke(CodeckTheme.border(scheme), lineWidth: 1)
                    )
                }
            }
        }
    }

    // MARK: - Recent Proposals

    @ViewBuilder
    private func recentSection(_ recent: [WorkstationProposal]) -> some View {
        DisclosureGroup {
            VStack(spacing: 8) {
                ForEach(recent) { prop in
                    HStack(alignment: .center, spacing: 10) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(prop.title)
                                .font(.footnote.weight(.semibold))
                                .lineLimit(1)
                            Text(recentMeta(prop))
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                        Spacer()
                        if let sessionName = prop.dispatchResult?.sessionName, !sessionName.isEmpty {
                            Button("打开会话") {
                                store.openSessionInChat(name: sessionName)
                            }
                            .font(.caption.weight(.semibold))
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }
                    .padding(.vertical, 6)
                    Divider()
                }
            }
            .padding(.top, 6)
        } label: {
            Text("最近已处理提议（\(recent.count)）")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.secondary)
        }
        .codeckCard()
    }

    private func recentMeta(_ p: WorkstationProposal) -> String {
        let status = p.status == "dismissed" ? "已忽略" : (p.dispatchResult?.status == "launched" ? "独立会话已启动" : p.dispatchResult?.status == "submitted" ? "已投递" : "已采纳")
        let parts = [status, p.dispatchResult?.sessionName.map { "会话 \($0)" }, p.dispatchResult?.error, CodeckTheme.relativeTime(fromMs: p.decidedAt ?? p.updatedAt)]
        return parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    // MARK: - Actions

    private func resolveInteraction(_ item: PendingInteraction, decision: String?, answer: String?) async {
        busyId = item.id
        defer { busyId = nil }
        do {
            try await store.api.answerPending(key: item.key, target: item.target, decision: decision, answer: answer)
            store.showNotice("已处理「\(item.target.session)」。")
            await store.refreshInbox()
        } catch {
            store.bannerError = error.localizedDescription
        }
    }

    private func resolveRiskApproval(_ apr: AlwaysOnApproval, decision: String) async {
        busyId = apr.id
        defer { busyId = nil }
        do {
            try await store.api.resolveAlwaysOnApproval(id: apr.id, decision: decision)
            store.showNotice(decision == "approved" ? "已批准风控审批。" : "已拒绝风控审批。")
            await store.refreshInbox()
        } catch {
            store.bannerError = error.localizedDescription
        }
    }

    private func acceptProposal(_ prop: WorkstationProposal) async {
        busyId = prop.id
        defer { busyId = nil }
        do {
            let res = try await store.api.acceptProposal(id: prop.id)
            if let spawned = res.proposal.dispatchResult?.sessionName {
                store.showNotice("已批准并派工至会话 \(spawned)。")
            } else {
                store.showNotice("已处理「\(prop.title)」。")
            }
            await store.refreshInbox()
            await store.refreshSessions()
        } catch {
            store.bannerError = error.localizedDescription
        }
    }

    private func dismissProposal(_ prop: WorkstationProposal) async {
        busyId = prop.id
        defer { busyId = nil }
        do {
            try await store.api.dismissProposal(id: prop.id)
            await store.refreshInbox()
        } catch {
            store.bannerError = error.localizedDescription
        }
    }

    private func decideNightly(_ item: NightlyReviewProposal, status: String) async {
        busyId = item.id
        defer { busyId = nil }
        do {
            try await store.api.decideNightlyReview(date: item.date, proposalId: item.proposalId, status: status)
            await store.refreshInbox()
        } catch {
            store.bannerError = error.localizedDescription
        }
    }

    private func dismissAllPending() async {
        isDismissingAll = true
        defer { isDismissingAll = false }
        do {
            let res = try await store.api.dismissAllInbox()
            let total = res.total ?? 0
            store.showNotice(total > 0 ? "已全部忽略 \(total) 项待处理事项。" : "没有可忽略的待处理事项。")
            await store.refreshInbox()
        } catch {
            store.bannerError = error.localizedDescription
        }
    }
}

// MARK: - Sub-cards

private struct UpdateAvailableBanner: View {
    let version: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: "arrow.down.circle.fill")
                    .font(.title3)
                    .foregroundStyle(CodeckTheme.accent)
                VStack(alignment: .leading, spacing: 2) {
                    Text("发现新版本 v\(version)")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                    Text("点击前往「设置 → 在线升级」一键更新")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
            .codeckCard()
        }
        .buttonStyle(.plain)
    }
}

private struct InteractionTodoCard: View {
    let item: PendingInteraction
    let busy: Bool
    let onRespond: (String?, String?) -> Void
    let onOpenSession: () -> Void
    @State private var freeAnswer = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                PillBadge(text: item.label ?? "待处理", color: CodeckTheme.warning)
                Text(item.target.session)
                    .font(.subheadline.weight(.semibold))
                Spacer()
                Button("会话", action: onOpenSession)
                    .font(.caption.weight(.medium))
            }

            Text(item.text)
                .font(.footnote)
                .fixedSize(horizontal: false, vertical: true)

            if item.actionable != true {
                Button("回到来源会话处理", action: onOpenSession)
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
            } else if item.kind == "approval" {
                HStack(spacing: 10) {
                    Button("允许") { onRespond("accept", nil) }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                    Button("拒绝") { onRespond("decline", nil) }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                }
                .disabled(busy)
            } else if let options = item.options, !options.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(options, id: \.self) { opt in
                            Button(opt) { onRespond(nil, opt) }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                        }
                    }
                }
                .disabled(busy)
            } else {
                HStack(spacing: 8) {
                    TextField("输入回答…", text: $freeAnswer)
                        .textFieldStyle(.roundedBorder)
                    Button("发送") {
                        let value = freeAnswer.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !value.isEmpty else { return }
                        onRespond(nil, value)
                        freeAnswer = ""
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(busy || freeAnswer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .codeckCard()
    }
}

private struct ApprovalTodoCard: View {
    let approval: AlwaysOnApproval
    let busy: Bool
    let onDecide: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                PillBadge(text: "风控审批", color: CodeckTheme.warning)
                Text(approval.sessionName ?? approval.scopeKey ?? "系统")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Text(CodeckTheme.relativeTime(fromMs: approval.createdAt))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            Text(approval.summary)
                .font(.subheadline.weight(.semibold))
            HStack(spacing: 10) {
                Button("批准") { onDecide("approved") }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                Button("拒绝") { onDecide("rejected") }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
            .disabled(busy)
        }
        .codeckCard()
    }
}

private struct ProposalTodoCard: View {
    let proposal: WorkstationProposal
    let busy: Bool
    let onAccept: () -> Void
    let onAdjust: () -> Void
    let onDismiss: () -> Void

    private var primaryTitle: String {
        if proposal.dispatchMode != "none" {
            return proposal.status == "failed" ? "重试派工" : "批准并派工"
        }
        return proposal.isFinding ? "知道了" : "批准"
    }

    private var dispatchSummary: String {
        let cfg = proposal.dispatchConfig
        if proposal.dispatchMode == "project" {
            return "新建 \(CodeckTheme.providerName(cfg?.provider)) 独立会话 · \(cfg?.cwd ?? "未指定目录")"
        }
        if proposal.dispatchMode == "session" {
            return "发送到会话 \(cfg?.target?.session ?? "未指定")"
        }
        return proposal.isFinding ? "跨源发现（可随时转为派工任务）" : "未指定派工目标"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 8) {
                PillBadge(
                    text: proposal.isFinding ? "发现" : "待批准任务",
                    color: proposal.isFinding ? CodeckTheme.info : CodeckTheme.accent
                )
                Spacer()
                Text(CodeckTheme.relativeTime(fromMs: proposal.createdAt))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            Text(proposal.title)
                .font(.subheadline.weight(.semibold))

            if !proposal.summary.isEmpty {
                Text(proposal.summary)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }

            if !proposal.evidence.isEmpty {
                Text("依据：\(proposal.evidence)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.leading, 8)
                    .overlay(Rectangle().fill(CodeckTheme.accent.opacity(0.45)).frame(width: 2), alignment: .leading)
            }

            if proposal.status == "failed", let err = proposal.dispatchResult?.error {
                Text("上次派发失败：\(err)")
                    .font(.caption)
                    .foregroundStyle(CodeckTheme.danger)
            }

            Text(dispatchSummary)
                .font(.caption2)
                .foregroundStyle(.secondary)

            HStack(spacing: 8) {
                Button(action: onAccept) {
                    if busy { ProgressView().controlSize(.small) }
                    else { Text(primaryTitle) }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)

                Button("调整派工", action: onAdjust)
                    .buttonStyle(.bordered)
                    .controlSize(.small)

                Spacer()

                Button("忽略", action: onDismiss)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
            }
            .disabled(busy || proposal.status == "dispatching")
        }
        .codeckCard()
    }
}

private struct NightlyReviewTodoCard: View {
    let item: NightlyReviewProposal
    let busy: Bool
    let onConvert: () -> Void
    let onApprove: () -> Void
    let onReject: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                PillBadge(text: "夜间复盘", color: .purple)
                Text("\(item.date) · \(item.proposalId)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
            }
            Text(item.displayTarget)
                .font(.subheadline.weight(.semibold))
            if !item.displaySuggestion.isEmpty {
                Text(item.displaySuggestion)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if !item.displayEvidence.isEmpty {
                Text("证据：\(item.displayEvidence)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(3)
            }
            HStack(spacing: 8) {
                Button("转为派工任务", action: onConvert)
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                Button("批准记录", action: onApprove)
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                Spacer()
                Button("忽略", action: onReject)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
            }
            .disabled(busy)
        }
        .codeckCard()
    }
}

private struct SessionUpdateRow: View {
    let update: SessionUpdateItem

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Circle()
                .fill(CodeckTheme.statusColor(executionState: update.executionState, needsAttention: !update.needsUser.isEmpty || update.attentionKind == "failed"))
                .frame(width: 8, height: 8)
                .padding(.top, 6)

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(update.session)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    PillBadge(text: CodeckTheme.providerName(update.provider), color: .secondary)
                    if let bot = update.bot {
                        PillBadge(text: bot.name, color: CodeckTheme.accent)
                    }
                    Spacer()
                    Text(CodeckTheme.relativeTime(fromMs: update.activityAt))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }

                let text = !update.needsUser.isEmpty
                    ? "待确认：\(update.needsUser)"
                    : (!update.summary.isEmpty ? update.summary : (update.cwd.map { "目录：\($0)" } ?? "运行中"))
                Text(text)
                    .font(.footnote)
                    .foregroundStyle(!update.needsUser.isEmpty ? CodeckTheme.warning : .primary)
                    .lineLimit(2)

                if !update.nextStep.isEmpty && update.needsUser.isEmpty {
                    Text("下一步：\(update.nextStep)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
        .padding(.vertical, 10)
    }
}

// MARK: - Composer & Adjust Sheets

struct ProposalDraft {
    var title: String
    var kind: String = "task"
    var summary: String = ""
    var prompt: String = ""
    var evidence: String = ""
    var source: String = "ios"
    var dedupeKey: String? = nil
    var nightlyDate: String? = nil
    var nightlyId: String? = nil
}

private struct ProposalComposerSheet: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.dismiss) private var dismiss

    let initial: ProposalDraft?
    let onSaved: () -> Void

    @State private var title = ""
    @State private var kind = "task"
    @State private var summary = ""
    @State private var prompt = ""
    @State private var evidence = ""
    @State private var dispatchMode = "project"
    @State private var provider = "codex"
    @State private var cwd = ""
    @State private var selectedSession = ""
    @State private var isSubmitting = false
    @State private var error: String?

    private var dispatchableSessions: [CodeckSession] {
        store.sessions.filter { s in
            guard let k = s.agent?.kind, let id = s.agent?.id, !id.isEmpty else { return false }
            return ["codex", "claude", "qodercli"].contains(k)
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("提议内容") {
                    TextField("标题", text: $title)
                    Picker("类型", selection: $kind) {
                        Text("待批准任务").tag("task")
                        Text("发现（Finding）").tag("finding")
                    }
                    TextField("摘要（可选）", text: $summary, axis: .vertical).lineLimit(2...4)
                    TextField("执行提示词（批准后发送给 Agent）", text: $prompt, axis: .vertical).lineLimit(3...6)
                    TextField("依据 / 来源（可选）", text: $evidence)
                }

                Section("派工配置") {
                    Picker("方式", selection: $dispatchMode) {
                        Text("新建独立会话").tag("project")
                        Text("发送到已有会话").tag("session")
                        Text("暂不派工").tag("none")
                    }
                    if dispatchMode == "project" {
                        Picker("Agent", selection: $provider) {
                            Text("Codex").tag("codex")
                            Text("Claude Code").tag("claude")
                            Text("Qoder CLI").tag("qodercli")
                        }
                        TextField("项目目录（服务器绝对路径）", text: $cwd)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    } else if dispatchMode == "session" {
                        Picker("目标会话", selection: $selectedSession) {
                            Text("请选择会话").tag("")
                            ForEach(dispatchableSessions) { s in
                                Text("\(s.name) (\(CodeckTheme.providerName(s.agent?.kind)))").tag(s.name)
                            }
                        }
                    }
                }

                if let error {
                    Section {
                        Text(error).foregroundStyle(CodeckTheme.danger).font(.footnote)
                    }
                }
            }
            .navigationTitle(initial?.nightlyId != nil ? "转为派工提议" : "新建提议")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSubmitting ? "提交中…" : "加入 Inbox") {
                        Task { await submit() }
                    }
                    .disabled(isSubmitting || title.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .onAppear {
                if let initial {
                    title = initial.title
                    kind = initial.kind
                    summary = initial.summary
                    prompt = initial.prompt
                    evidence = initial.evidence
                }
                if cwd.isEmpty {
                    cwd = store.sessions.compactMap(\.effectiveCwd).first ?? ""
                }
            }
        }
    }

    private func submit() async {
        isSubmitting = true
        error = nil
        defer { isSubmitting = false }
        var body: [String: Any] = [
            "title": title.trimmingCharacters(in: .whitespacesAndNewlines),
            "kind": kind,
            "summary": summary.trimmingCharacters(in: .whitespacesAndNewlines),
            "prompt": prompt.trimmingCharacters(in: .whitespacesAndNewlines),
            "evidence": evidence.trimmingCharacters(in: .whitespacesAndNewlines),
            "source": initial?.source ?? "ios",
            "dispatchMode": dispatchMode,
        ]
        if let key = initial?.dedupeKey { body["dedupeKey"] = key }
        if dispatchMode == "project" {
            body["project"] = ["provider": provider, "cwd": cwd.trimmingCharacters(in: .whitespacesAndNewlines)]
        } else if dispatchMode == "session" {
            body["session"] = selectedSession
        }
        do {
            _ = try await store.api.createProposal(body: body)
            if let d = initial?.nightlyDate, let id = initial?.nightlyId {
                try? await store.api.decideNightlyReview(date: d, proposalId: id, status: "approved")
            }
            onSaved()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct AdjustDispatchSheet: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.dismiss) private var dismiss

    let proposal: WorkstationProposal
    let onAccepted: () -> Void

    @State private var prompt = ""
    @State private var dispatchMode = "project"
    @State private var provider = "codex"
    @State private var cwd = ""
    @State private var selectedSession = ""
    @State private var isSubmitting = false
    @State private var error: String?

    private var dispatchableSessions: [CodeckSession] {
        store.sessions.filter { s in
            guard let k = s.agent?.kind, let id = s.agent?.id, !id.isEmpty else { return false }
            return ["codex", "claude", "qodercli"].contains(k)
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("提议") {
                    Text(proposal.title).font(.headline)
                    TextField("执行提示词", text: $prompt, axis: .vertical).lineLimit(3...8)
                }
                Section("派工目标") {
                    Picker("方式", selection: $dispatchMode) {
                        Text("新建独立会话").tag("project")
                        Text("发送到已有会话").tag("session")
                        Text("仅标记采纳").tag("none")
                    }
                    if dispatchMode == "project" {
                        Picker("Agent", selection: $provider) {
                            Text("Codex").tag("codex")
                            Text("Claude Code").tag("claude")
                            Text("Qoder CLI").tag("qodercli")
                        }
                        TextField("项目目录（绝对路径）", text: $cwd)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    } else if dispatchMode == "session" {
                        Picker("目标会话", selection: $selectedSession) {
                            Text("请选择会话").tag("")
                            ForEach(dispatchableSessions) { s in
                                Text("\(s.name) (\(CodeckTheme.providerName(s.agent?.kind)))").tag(s.name)
                            }
                        }
                    }
                }
                if let error {
                    Section { Text(error).foregroundStyle(CodeckTheme.danger).font(.footnote) }
                }
            }
            .navigationTitle("调整并批准派工")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSubmitting ? "派发中…" : "批准并派工") { Task { await accept() } }
                        .disabled(isSubmitting)
                }
            }
            .onAppear {
                prompt = proposal.prompt
                dispatchMode = proposal.dispatchMode
                provider = proposal.dispatchConfig?.provider ?? "codex"
                cwd = proposal.dispatchConfig?.cwd ?? store.sessions.compactMap(\.effectiveCwd).first ?? ""
                selectedSession = proposal.dispatchConfig?.target?.session ?? ""
            }
        }
    }

    private func accept() async {
        isSubmitting = true
        error = nil
        defer { isSubmitting = false }
        var overrides: [String: Any] = [
            "dispatchMode": dispatchMode,
            "prompt": prompt.trimmingCharacters(in: .whitespacesAndNewlines),
        ]
        if dispatchMode == "project" {
            overrides["project"] = ["provider": provider, "cwd": cwd.trimmingCharacters(in: .whitespacesAndNewlines)]
        } else if dispatchMode == "session" {
            overrides["session"] = selectedSession
        }
        do {
            let res = try await store.api.acceptProposal(id: proposal.id, overrides: overrides)
            if let name = res.proposal.dispatchResult?.sessionName {
                store.showNotice("已派工至会话 \(name)。")
            }
            onAccepted()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
