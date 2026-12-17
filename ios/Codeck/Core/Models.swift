import Foundation

// MARK: - Sessions

struct SessionsResponse: Codable {
    let sessions: [CodeckSession]
}

struct CodeckSession: Codable, Identifiable, Equatable {
    var id: String { "\(name)#\(createdAt ?? 0)" }
    let name: String
    let createdAt: Double?
    let activityAt: Double?
    let cwd: String?
    let status: String?
    let executionState: String?
    let agent: SessionAgent?
    let checkpoint: SessionCheckpoint?
    let liveOutput: String?

    var effectiveExecutionState: String {
        if let executionState, !executionState.isEmpty { return executionState }
        let s = (status ?? "").lowercased()
        if s == "working" || s == "running" { return "working" }
        if s == "background" { return "background" }
        return "idle"
    }

    var displayTitle: String {
        if let agentName = agent?.name, !agentName.isEmpty { return agentName }
        return name
    }

    var effectiveCwd: String? {
        agent?.cwd ?? cwd
    }

    var target: WorkstationTarget? {
        guard let createdAt, createdAt > 0,
              let kind = agent?.kind, !kind.isEmpty,
              let threadId = agent?.id, !threadId.isEmpty else { return nil }
        return WorkstationTarget(session: name, createdAt: Int64(createdAt), provider: kind, threadId: threadId)
    }
}

struct SessionAgent: Codable, Equatable {
    let kind: String
    let id: String?
    let name: String?
    let activity: String?
    let cwd: String?
    let question: SessionNativeQuestion?
    let liveOutput: String?
}

struct FlexibleQuestionOption: Codable, Equatable {
    let label: String
    let description: String?

    init(label: String, description: String? = nil) {
        self.label = label
        self.description = description
    }

    init(from decoder: Decoder) throws {
        if let single = try? decoder.singleValueContainer(), let str = try? single.decode(String.self) {
            self.label = str
            self.description = nil
            return
        }
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let labelVal = (try? container.decode(String.self, forKey: .label))
            ?? (try? container.decode(String.self, forKey: .text))
            ?? ""
        self.label = labelVal
        self.description = try? container.decode(String.self, forKey: .description)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(label, forKey: .label)
        try container.encodeIfPresent(description, forKey: .description)
    }

    private enum CodingKeys: String, CodingKey {
        case label
        case text
        case description
    }
}

struct SessionNativeQuestion: Codable, Equatable {
    let id: String?
    let question: String?
    let text: String?
    let prompt: String?
    let options: [FlexibleQuestionOption]?
}

struct SessionCheckpoint: Codable, Equatable {
    let text: String?
    let updatedAt: String?
    let stale: Bool?
    let taskId: String?
    let progress: CheckpointProgress?
    let attention: CheckpointAttention?
}

struct CheckpointProgress: Codable, Equatable {
    let goal: String?
    let verified: String?
    let current: String?
    let next: String?
    let needsUser: String?
    let sourceTurnId: String?
}

struct CheckpointAttention: Codable, Equatable {
    let id: String?
    let kind: String?
    let at: String?
}

struct WorkstationTarget: Codable, Equatable, Hashable {
    let session: String
    let createdAt: Int64
    let provider: String
    let threadId: String
}

// MARK: - Unified Inbox & Proposed Tasks

struct InboxSnapshot: Codable {
    let generatedAt: Double?
    let counts: InboxCounts
    let todos: InboxTodos
    let updates: [SessionUpdateItem]
    let recentProposals: [WorkstationProposal]?
}

struct InboxCounts: Codable, Equatable {
    let todos: Int
    let pending: Int
    let approvals: Int
    let proposals: Int
    let nightlyReviews: Int
    let updates: Int

    static let empty = InboxCounts(todos: 0, pending: 0, approvals: 0, proposals: 0, nightlyReviews: 0, updates: 0)
}

struct InboxTodos: Codable {
    let interactions: [PendingInteraction]
    let approvals: [AlwaysOnApproval]
    let proposals: [WorkstationProposal]
    let nightlyReviews: [NightlyReviewProposal]
}

struct PendingInteraction: Codable, Identifiable {
    var id: String { key }
    let key: String
    let kind: String
    let label: String?
    let text: String
    let actionable: Bool?
    let options: [String]?
    let native: Bool?
    let anchor: String?
    let target: WorkstationTarget
}

struct AlwaysOnApproval: Codable, Identifiable {
    let id: String
    let scopeKey: String?
    let sessionName: String?
    let summary: String
    let risk: String?
    let status: String?
    let createdAt: Double?
}

struct WorkstationProposal: Codable, Identifiable {
    let id: String
    let dedupeKey: String?
    let kind: String
    let title: String
    let summary: String
    let prompt: String
    let evidence: String
    let source: String
    let botId: String?
    let dispatchMode: String
    let dispatchConfig: ProposalDispatchConfig?
    let status: String
    let decisionNote: String?
    let dispatchResult: ProposalDispatchResult?
    let createdAt: Double?
    let updatedAt: Double?
    let decidedAt: Double?

    var isFinding: Bool { kind == "finding" }
}

struct ProposalDispatchConfig: Codable {
    let provider: String?
    let cwd: String?
    let sessionName: String?
    let target: WorkstationTarget?
}

struct ProposalDispatchResult: Codable {
    let mode: String?
    let sessionName: String?
    let paneId: String?
    let provider: String?
    let cwd: String?
    let commandId: String?
    let taskId: String?
    let target: WorkstationTarget?
    let status: String?
    let error: String?
}

struct ProposalAcceptResponse: Codable {
    let proposal: WorkstationProposal
}

struct InboxDismissAllResponse: Codable {
    let dismissedProposals: Int?
    let dismissedApprovals: Int?
    let dismissedNightlyReviews: Int?
    let total: Int?
}

struct NightlyReviewProposal: Codable, Identifiable {
    var id: String { "\(date)#\(proposalId)" }
    let date: String
    let proposalId: String
    let kind: String?
    let target: String?
    let sessions: [String]?
    let evidence: String?
    let suggestion: String?
    let status: String?

    var displayTarget: String { target ?? "未指定落点" }
    var displayEvidence: String { evidence ?? "" }
    var displaySuggestion: String { suggestion ?? "" }

    enum CodingKeys: String, CodingKey {
        case date
        case proposalId = "id"
        case kind
        case target
        case sessions
        case evidence
        case suggestion
        case status
    }
}

struct SessionUpdateItem: Codable, Identifiable {
    var id: String { "\(session)#\(createdAt ?? 0)" }
    let session: String
    let createdAt: Double?
    let provider: String
    let threadId: String?
    let target: WorkstationTarget?
    let executionState: String
    let statusLabel: String
    let activityAt: Double?
    let cwd: String?
    let bot: BotSummary?
    let task: TaskSummary?
    let summary: String
    let nextStep: String
    let needsUser: String
    let attentionKind: String?
    let sourceTurnId: String?
}

struct BotSummary: Codable {
    let id: String
    let name: String
}

struct TaskSummary: Codable {
    let id: String
    let title: String
    let status: String
}

// MARK: - Workstation & Pages

struct WorkstationOverview: Codable {
    let tasks: [WorkstationTask]
    let bots: [WorkstationBot]
}

struct WorkstationBot: Codable, Identifiable {
    let id: String
    let name: String
    let purpose: String
    let instructions: String?
    let target: WorkstationTarget
    let createdAt: Double?
}

struct WorkstationTask: Codable, Identifiable {
    let id: String
    let title: String
    let target: WorkstationTarget
    let anchor: String?
    let botId: String?
    let status: String
    let progress: String
    let createdAt: Double?
    let updatedAt: Double?
}

struct AutomationsResponse: Codable {
    let rules: [AutomationRule]
}

struct AutomationRule: Codable, Identifiable {
    let id: String
    let kind: String?
    let status: String
    let reason: String
    let sessionName: String?
    let provider: String?
    let cwd: String?
    let dueAt: Double?
    let recurrenceMs: Double?
    let lastStatus: String?
}

struct PublishedPagesResponse: Codable {
    let pages: [PublishedPage]
}

struct PublishedPage: Codable, Identifiable {
    let id: String
    let title: String
    let folder: String?
    let url: String?
    let updatedAt: String?
}

struct PageShareResponse: Codable {
    let url: String
    let expiresAt: String?
}

// MARK: - Thread & Chat Transcript

struct ThreadPayload: Identifiable {
    let id: String
    let provider: String
    let turns: [ChatTurn]
    let truncated: Bool
    let historyCursor: String?
    let oldestTurnId: String?
    let livePaneOutput: String?
    let historyLoading: Bool
    let historyError: String?
}

struct ChatTurn: Identifiable {
    let id: String
    let status: String
    let error: String?
    let items: [ChatItem]
}

struct ChatItem: Identifiable {
    let id: String
    let type: String
    let text: String
    let title: String?
    let status: String?
    let deliveryStatus: String?
    let detailBody: String?
}

// MARK: - Mobile Release / OTA

struct MobileReleaseInfo: Codable {
    let bundleId: String?
    let githubRepo: String?
    let version: String?
    let build: Int?
    let minOSVersion: String?
    let changelog: String?
    let downloadUrl: String?
    let altstoreSourceUrl: String?
    let selfHostedSourceUrl: String?
    let installPageUrl: String?
    let sidestoreAddUrl: String?
    let altstoreAddUrl: String?
    let size: Int64?
    let sha256: String?
    let publishedAt: String?
    let source: String?
}
