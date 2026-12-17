import Foundation

enum CodeckAPIError: LocalizedError {
    case invalidURL
    case unauthorized
    case untrustedCertificate(ServerCertificateInfo)
    case serverError(Int, String)
    case decodingError(String)
    case transport(String)

    var errorDescription: String? {
        switch self {
        case .invalidURL: return "服务器地址格式无效，请填写完整的 https:// 地址。"
        case .unauthorized: return "访问令牌无效或无 owner 权限。"
        case .untrustedCertificate(let info): return "服务器使用自签名证书（\(info.host)），请核对指纹后信任。"
        case .serverError(_, let msg): return msg
        case .decodingError(let msg): return "数据解析失败：\(msg)"
        case .transport(let msg): return "网络连接失败：\(msg)"
        }
    }
}

final class CodeckAPI {
    let tlsDelegate = CodeckTLSDelegate()
    private(set) var profile: ServerProfile?
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 120
        config.waitsForConnectivity = false
        return URLSession(configuration: config, delegate: tlsDelegate, delegateQueue: nil)
    }()

    func configure(profile: ServerProfile?) {
        self.profile = profile
        if let profile, let url = URL(string: normalizeBaseURL(profile.baseURL)) {
            tlsDelegate.configure(host: url.host, pinnedSHA256: profile.pinnedCertSHA256)
        } else {
            tlsDelegate.configure(host: nil, pinnedSHA256: nil)
        }
    }

    func normalizeBaseURL(_ raw: String) -> String {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.lowercased().hasPrefix("http://") && !trimmed.lowercased().hasPrefix("https://") {
            trimmed = "https://" + trimmed
        }
        while trimmed.hasSuffix("/") { trimmed.removeLast() }
        return trimmed
    }

    private func makeURL(path: String) throws -> URL {
        guard let profile else { throw CodeckAPIError.invalidURL }
        let base = normalizeBaseURL(profile.baseURL)
        guard let url = URL(string: base + path) else { throw CodeckAPIError.invalidURL }
        return url
    }

    func requestRaw(
        path: String,
        method: String = "GET",
        jsonBody: Any? = nil,
        rawBody: Data? = nil,
        contentType: String? = nil,
        overrideProfile: ServerProfile? = nil
    ) async throws -> (Data, HTTPURLResponse) {
        let activeProfile = overrideProfile ?? profile
        guard let activeProfile else { throw CodeckAPIError.invalidURL }
        let base = normalizeBaseURL(activeProfile.baseURL)
        guard let url = URL(string: base + path) else { throw CodeckAPIError.invalidURL }

        if let overrideProfile {
            tlsDelegate.configure(host: url.host, pinnedSHA256: overrideProfile.pinnedCertSHA256)
        }

        var req = URLRequest(url: url)
        req.httpMethod = method
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.setValue("Bearer \(activeProfile.token)", forHTTPHeaderField: "Authorization")

        if let jsonBody {
            req.httpBody = try JSONSerialization.data(withJSONObject: jsonBody)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        } else if let rawBody {
            req.httpBody = rawBody
            req.setValue(contentType ?? "application/octet-stream", forHTTPHeaderField: "Content-Type")
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            if let cert = tlsDelegate.consumeUntrustedCertificate() {
                throw CodeckAPIError.untrustedCertificate(cert)
            }
            throw CodeckAPIError.transport(error.localizedDescription)
        }

        guard let http = response as? HTTPURLResponse else {
            throw CodeckAPIError.transport("无效的服务器响应")
        }
        if http.statusCode == 401 || http.statusCode == 403 {
            let msg = Self.extractErrorMessage(from: data) ?? "访问令牌无效或无权限"
            if http.statusCode == 401 { throw CodeckAPIError.unauthorized }
            throw CodeckAPIError.serverError(http.statusCode, msg)
        }
        if !(200...299).contains(http.statusCode) {
            let msg = Self.extractErrorMessage(from: data) ?? "请求失败（HTTP \(http.statusCode)）"
            throw CodeckAPIError.serverError(http.statusCode, msg)
        }
        return (data, http)
    }

    func request<T: Decodable>(
        _ type: T.Type,
        path: String,
        method: String = "GET",
        jsonBody: Any? = nil,
        overrideProfile: ServerProfile? = nil
    ) async throws -> T {
        let (data, _) = try await requestRaw(path: path, method: method, jsonBody: jsonBody, overrideProfile: overrideProfile)
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw CodeckAPIError.decodingError(error.localizedDescription)
        }
    }

    static func extractErrorMessage(from data: Data) -> String? {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let message = obj["error"] as? String, !message.isEmpty else {
            return nil
        }
        return message
    }

    // MARK: - Domain Calls

    func verifyConnection(profile: ServerProfile) async throws -> [CodeckSession] {
        let res = try await request(SessionsResponse.self, path: "/api/sessions", overrideProfile: profile)
        return res.sessions
    }

    func listSessions() async throws -> [CodeckSession] {
        try await request(SessionsResponse.self, path: "/api/sessions").sessions
    }

    func createSession(name: String, client: String, cwd: String?, resume: Bool) async throws {
        var body: [String: Any] = ["name": name, "client": client, "mode": resume ? "resume" : "new"]
        if let cwd, !cwd.trimmingCharacters(in: .whitespaces).isEmpty { body["cwd"] = cwd.trimmingCharacters(in: .whitespaces) }
        _ = try await requestRaw(path: "/api/sessions", method: "POST", jsonBody: body)
    }

    func renameSession(name: String, newName: String) async throws {
        let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? name
        _ = try await requestRaw(path: "/api/sessions/\(encoded)", method: "PATCH", jsonBody: ["name": newName])
    }

    func closeSession(name: String) async throws {
        let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? name
        _ = try await requestRaw(path: "/api/sessions/\(encoded)", method: "DELETE")
    }

    func handoffSession(name: String) async throws -> String {
        let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? name
        let (data, _) = try await requestRaw(path: "/api/sessions/\(encoded)/handoff", method: "POST", jsonBody: [:])
        if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let session = obj["session"] as? String {
            return session
        }
        return name
    }

    func fetchInbox() async throws -> InboxSnapshot {
        try await request(InboxSnapshot.self, path: "/api/workstation/inbox")
    }

    func dismissAllInbox() async throws -> InboxDismissAllResponse {
        try await request(InboxDismissAllResponse.self, path: "/api/workstation/inbox/dismiss-all", method: "POST", jsonBody: [:])
    }

    func createProposal(body: [String: Any]) async throws -> WorkstationProposal {
        try await request(WorkstationProposal.self, path: "/api/workstation/proposals", method: "POST", jsonBody: body)
    }

    func acceptProposal(id: String, overrides: [String: Any] = [:]) async throws -> ProposalAcceptResponse {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await request(ProposalAcceptResponse.self, path: "/api/workstation/proposals/\(encoded)/accept", method: "POST", jsonBody: overrides)
    }

    func dismissProposal(id: String, note: String? = nil) async throws {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        var body: [String: Any] = [:]
        if let note, !note.isEmpty { body["note"] = note }
        _ = try await requestRaw(path: "/api/workstation/proposals/\(encoded)/dismiss", method: "POST", jsonBody: body)
    }

    func answerPending(key: String, target: WorkstationTarget, decision: String? = nil, answer: String? = nil) async throws {
        var body: [String: Any] = [
            "key": key,
            "target": [
                "session": target.session,
                "createdAt": target.createdAt,
                "provider": target.provider,
                "threadId": target.threadId,
            ],
        ]
        if let decision { body["decision"] = decision }
        if let answer { body["answer"] = answer }
        _ = try await requestRaw(path: "/api/workstation/pending/answer", method: "POST", jsonBody: body)
    }

    func resolveAlwaysOnApproval(id: String, decision: String) async throws {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await requestRaw(path: "/api/always-on/approvals/\(encoded)/resolve", method: "POST", jsonBody: ["decision": decision])
    }

    func decideNightlyReview(date: String, proposalId: String, status: String) async throws {
        let encoded = date.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? date
        _ = try await requestRaw(path: "/api/nightly-reviews/\(encoded)/decisions", method: "POST", jsonBody: ["id": proposalId, "status": status])
    }

    func fetchWorkstationOverview() async throws -> WorkstationOverview {
        try await request(WorkstationOverview.self, path: "/api/workstation")
    }

    func fetchAutomations() async throws -> [AutomationRule] {
        try await request(AutomationsResponse.self, path: "/api/workstation/automations").rules
    }

    func setAutomationEnabled(id: String, enabled: Bool) async throws {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await requestRaw(path: "/api/workstation/automations/\(encoded)", method: "PATCH", jsonBody: ["enabled": enabled])
    }

    func runAutomationNow(id: String) async throws {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let reqId = "ios-\(UUID().uuidString.prefix(12))"
        _ = try await requestRaw(path: "/api/workstation/automations/\(encoded)/run", method: "POST", jsonBody: ["requestId": reqId])
    }

    func fetchPages() async throws -> [PublishedPage] {
        try await request(PublishedPagesResponse.self, path: "/api/pages").pages
    }

    func sharePage(id: String, ttl: String = "7d") async throws -> PageShareResponse {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await request(PageShareResponse.self, path: "/api/pages/\(encoded)/share", method: "POST", jsonBody: ["ttl": ttl])
    }

    func uploadAttachment(data: Data, fileName: String, contentType: String) async throws -> String {
        var components = URLComponents()
        components.path = "/api/uploads/files"
        components.queryItems = [
            URLQueryItem(name: "name", value: fileName),
            URLQueryItem(name: "workTitle", value: fileName),
        ]
        let path = components.string ?? "/api/uploads/files"
        let (resData, _) = try await requestRaw(path: path, method: "POST", rawBody: data, contentType: contentType)
        guard let obj = try? JSONSerialization.jsonObject(with: resData) as? [String: Any],
              let serverPath = obj["path"] as? String else {
            throw CodeckAPIError.decodingError("上传未返回文件路径")
        }
        return serverPath
    }

    func fetchMobileRelease(force: Bool = false) async throws -> MobileReleaseInfo {
        let suffix = force ? "?refresh=1" : ""
        return try await request(MobileReleaseInfo.self, path: "/api/mobile/release\(suffix)")
    }

    /// Syncs a web login session cookie if the Codeck server has CODECK_WEB_AUTH=1 enabled.
    func fetchWebAuthCookies() async -> [HTTPCookie] {
        guard let profile, let url = try? makeURL(path: "/api/web-login") else { return [] }
        do {
            let (_, http) = try await requestRaw(path: "/api/web-login", method: "POST", jsonBody: ["token": profile.token])
            if let fields = http.allHeaderFields as? [String: String] {
                return HTTPCookie.cookies(withResponseHeaderFields: fields, for: url)
            }
        } catch {
            // CODECK_WEB_AUTH=0 returns 404, which is expected and safe to ignore.
        }
        return []
    }
}

// MARK: - Flexible Thread JSON Parser

enum ThreadParser {
    static func parseThread(_ dict: [String: Any], fallbackProvider: String) -> ThreadPayload {
        let id = (dict["id"] as? String) ?? UUID().uuidString
        let provider = (dict["provider"] as? String) ?? fallbackProvider
        let rawTurns = (dict["turns"] as? [[String: Any]]) ?? []
        let turns = rawTurns.map(parseTurn)
        let truncated = (dict["truncated"] as? Bool) ?? false
        let historyCursor = dict["historyCursor"] as? String
        let oldestTurnId = dict["oldestTurnId"] as? String
        let historyLoading = (dict["historyLoading"] as? Bool) ?? false
        let historyError = dict["historyError"] as? String
        var livePaneOutput: String?
        if let tmux = dict["tmux"] as? [String: Any], let out = tmux["liveOutput"] as? String, !out.isEmpty {
            livePaneOutput = out
        } else if let out = dict["liveOutput"] as? String, !out.isEmpty {
            livePaneOutput = out
        }
        return ThreadPayload(
            id: id,
            provider: provider,
            turns: turns,
            truncated: truncated,
            historyCursor: historyCursor,
            oldestTurnId: oldestTurnId,
            livePaneOutput: livePaneOutput,
            historyLoading: historyLoading,
            historyError: historyError
        )
    }

    private static func parseTurn(_ dict: [String: Any]) -> ChatTurn {
        let id = (dict["id"] as? String) ?? UUID().uuidString
        let status = (dict["status"] as? String) ?? "completed"
        var errorText: String?
        if let err = dict["error"] as? String, !err.isEmpty {
            errorText = err
        } else if let errObj = dict["error"] as? [String: Any], let msg = errObj["message"] as? String {
            errorText = msg
        }
        let rawItems = (dict["items"] as? [[String: Any]]) ?? []
        let items = rawItems.enumerated().map { index, item in
            parseItem(item, fallbackId: "\(id)-\(index)")
        }
        return ChatTurn(id: id, status: status, error: errorText, items: items)
    }

    private static func parseItem(_ item: [String: Any], fallbackId: String) -> ChatItem {
        let id = (item["id"] as? String) ?? fallbackId
        let type = (item["type"] as? String) ?? "unknown"
        let status = item["status"] as? String
        var deliveryStatus: String?
        if let delivery = item["delivery"] as? [String: Any] {
            let st = delivery["status"] as? String
            let sub = delivery["submissionStatus"] as? String
            if st == "received" { deliveryStatus = "Agent 已接收" }
            else if st == "unknown" { deliveryStatus = "送达状态未知" }
            else if st == "accepted" { deliveryStatus = sub == "unconfirmed" ? "提交未确认" : "等待 Agent 确认" }
        }

        switch type {
        case "userMessage":
            let text = extractText(from: item)
            return ChatItem(id: id, type: type, text: text, title: nil, status: status, deliveryStatus: deliveryStatus, detailBody: nil)
        case "agentMessage", "agentError", "terminalOutput":
            let text = (item["text"] as? String) ?? extractText(from: item)
            return ChatItem(id: id, type: type, text: text, title: nil, status: status, deliveryStatus: nil, detailBody: nil)
        case "reasoning":
            let body: String
            if let arr = item["summary"] as? [String] { body = arr.joined(separator: "\n") }
            else if let s = item["summary"] as? String { body = s }
            else { body = (item["text"] as? String) ?? "" }
            return ChatItem(id: id, type: type, text: "", title: "思考过程", status: status ?? "completed", deliveryStatus: nil, detailBody: body)
        case "commandExecution":
            let cmd: String
            if let arr = item["command"] as? [String] { cmd = arr.joined(separator: " ") }
            else if let s = item["command"] as? String { cmd = s }
            else { cmd = "运行命令" }
            let out = (item["aggregatedOutput"] as? String) ?? (item["output"] as? String) ?? ""
            let body = [cmd, out].filter { !$0.isEmpty }.joined(separator: "\n\n")
            return ChatItem(id: id, type: type, text: "", title: cmd, status: status, deliveryStatus: nil, detailBody: body)
        case "fileChange":
            let changes = (item["changes"] as? [[String: Any]]) ?? []
            let paths = changes.compactMap { ($0["path"] as? String) ?? ($0["file"] as? String) }
            let title = paths.isEmpty ? "修改文件" : "修改 \(paths.count) 个文件"
            let body = paths.joined(separator: "\n")
            return ChatItem(id: id, type: type, text: "", title: title, status: status, deliveryStatus: nil, detailBody: body.isEmpty ? prettyJSON(item["changes"] ?? item["diff"] ?? item["patch"]) : body)
        case "mcpToolCall", "dynamicToolCall":
            let name = (item["tool"] as? String) ?? (item["name"] as? String) ?? (item["server"] as? String) ?? "工具调用"
            let body = [prettyJSON(item["arguments"] ?? item["input"]), prettyJSON(item["result"] ?? item["output"] ?? item["error"])].filter { !$0.isEmpty }.joined(separator: "\n\n")
            return ChatItem(id: id, type: type, text: "", title: name, status: status, deliveryStatus: nil, detailBody: body)
        case "webSearch":
            let query = (item["query"] as? String) ?? "搜索网页"
            return ChatItem(id: id, type: type, text: "", title: query, status: status ?? "completed", deliveryStatus: nil, detailBody: prettyJSON(item))
        case "plan":
            let body = (item["text"] as? String) ?? prettyJSON(item["items"] ?? item)
            return ChatItem(id: id, type: type, text: "", title: "执行计划", status: status ?? "completed", deliveryStatus: nil, detailBody: body)
        default:
            let title = (item["tool"] as? String) ?? type
            return ChatItem(id: id, type: type, text: (item["text"] as? String) ?? "", title: title, status: status, deliveryStatus: nil, detailBody: prettyJSON(item))
        }
    }

    private static func extractText(from item: [String: Any]) -> String {
        if let text = item["text"] as? String, !text.isEmpty { return text }
        if let content = item["content"] as? [[String: Any]] {
            return content.compactMap { $0["text"] as? String }.joined(separator: "\n")
        }
        return ""
    }

    private static func prettyJSON(_ value: Any?) -> String {
        guard let value, JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted]),
              let str = String(data: data, encoding: .utf8) else {
            if let str = value as? String { return str }
            return ""
        }
        return str
    }
}
