import Foundation

final class AgentSocketClient {
    enum ConnectionState: Equatable {
        case disconnected
        case connecting
        case connected
        case error(String)
    }

    private let tlsDelegate: CodeckTLSDelegate
    private let lock = NSLock()
    private var urlSession: URLSession?
    private var task: URLSessionWebSocketTask?
    private var profile: ServerProfile?
    private var generation = 0
    private var nextRequestId = 1
    private var pendingRequests: [Int: CheckedContinuation<[String: Any], Error>] = [:]
    private var heartbeatTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var isStopped = true

    var onStateChange: (@MainActor (ConnectionState) -> Void)?
    var onSessionsSnapshot: (@MainActor ([CodeckSession]) -> Void)?
    var onThreadSnapshot: (@MainActor (ThreadPayload) -> Void)?
    var onLiveEvent: (@MainActor (String, String, [String: Any]) -> Void)?

    init(tlsDelegate: CodeckTLSDelegate) {
        self.tlsDelegate = tlsDelegate
    }

    func connect(profile: ServerProfile) {
        self.profile = profile
        self.isStopped = false
        reconnectTask?.cancel()
        openSocket()
    }

    func disconnect() {
        isStopped = true
        generation += 1
        reconnectTask?.cancel()
        heartbeatTask?.cancel()
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
        failAllPending(message: "连接已关闭")
        Task { @MainActor in onStateChange?(.disconnected) }
    }

    private func base64UrlToken(_ token: String) -> String {
        Data(token.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private func openSocket() {
        guard !isStopped, let profile else { return }
        generation += 1
        let currentGen = generation
        heartbeatTask?.cancel()
        task?.cancel(with: .goingAway, reason: nil)

        var base = profile.baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        if !base.lowercased().hasPrefix("http://") && !base.lowercased().hasPrefix("https://") {
            base = "https://" + base
        }
        while base.hasSuffix("/") { base.removeLast() }
        let wsString: String
        if base.lowercased().hasPrefix("https://") {
            wsString = "wss://" + base.dropFirst("https://".count) + "/agent"
        } else if base.lowercased().hasPrefix("http://") {
            wsString = "ws://" + base.dropFirst("http://".count) + "/agent"
        } else {
            return
        }
        guard let url = URL(string: wsString) else { return }
        tlsDelegate.configure(host: url.host, pinnedSHA256: profile.pinnedCertSHA256)

        if urlSession == nil {
            let config = URLSessionConfiguration.default
            config.timeoutIntervalForRequest = 30
            urlSession = URLSession(configuration: config, delegate: tlsDelegate, delegateQueue: nil)
        }

        Task { @MainActor in onStateChange?(.connecting) }
        let subprotocol = "codeck.\(base64UrlToken(profile.token))"
        let wsTask = urlSession!.webSocketTask(with: url, protocols: [subprotocol])
        self.task = wsTask
        wsTask.resume()
        receiveLoop(task: wsTask, generation: currentGen)
        startHeartbeat(task: wsTask, generation: currentGen)
    }

    private func startHeartbeat(task: URLSessionWebSocketTask, generation: Int) {
        heartbeatTask?.cancel()
        heartbeatTask = Task { [weak self] in
            var pingId = 1
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 20_000_000_000)
                guard let self, self.generation == generation, !self.isStopped else { return }
                let payload = "{\"type\":\"ping\",\"id\":\(pingId)}"
                pingId += 1
                try? await task.send(.string(payload))
            }
        }
    }

    private func receiveLoop(task: URLSessionWebSocketTask, generation: Int) {
        task.receive { [weak self] result in
            guard let self, self.generation == generation else { return }
            switch result {
            case .success(let message):
                switch message {
                case .string(let text):
                    self.handleTextFrame(text)
                case .data(let data):
                    if let text = String(data: data, encoding: .utf8) {
                        self.handleTextFrame(text)
                    }
                @unknown default:
                    break
                }
                self.receiveLoop(task: task, generation: generation)
            case .failure(let error):
                self.failAllPending(message: "Agent 连接中断")
                let desc = error.localizedDescription
                Task { @MainActor in self.onStateChange?(.error(desc)) }
                self.scheduleReconnect(generation: generation)
            }
        }
    }

    private func scheduleReconnect(generation: Int) {
        guard !isStopped, self.generation == generation else { return }
        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            guard let self, !self.isStopped, self.generation == generation else { return }
            self.openSocket()
        }
    }

    private func handleTextFrame(_ text: String) {
        guard let data = text.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }

        if let id = json["id"] as? Int, let continuation = removePending(id: id) {
            if (json["ok"] as? Bool) == true {
                let result = (json["result"] as? [String: Any]) ?? [:]
                continuation.resume(returning: result)
            } else {
                let message = (json["error"] as? String) ?? "Agent 请求失败"
                continuation.resume(throwing: CodeckAPIError.serverError(500, message))
            }
            return
        }

        guard let type = json["type"] as? String else { return }
        if type == "pong" { return }
        if type == "ready" {
            Task { @MainActor in self.onStateChange?(.connected) }
            return
        }
        if type == "sessionsSnapshot", let snapshot = json["snapshot"] as? [String: Any],
           let sessionsObj = snapshot["sessions"],
           let sessionsData = try? JSONSerialization.data(withJSONObject: sessionsObj),
           let decoded = try? JSONDecoder().decode([CodeckSession].self, from: sessionsData) {
            Task { @MainActor in self.onSessionsSnapshot?(decoded) }
            return
        }
        if type == "threadSnapshot", let threadDict = json["thread"] as? [String: Any] {
            let targetProvider = ((json["target"] as? [String: Any])?["provider"] as? String) ?? "codex"
            let payload = ThreadParser.parseThread(threadDict, fallbackProvider: targetProvider)
            Task { @MainActor in self.onThreadSnapshot?(payload) }
            return
        }
        if type == "event",
           let provider = json["provider"] as? String,
           let method = json["method"] as? String {
            let params = (json["params"] as? [String: Any]) ?? [:]
            Task { @MainActor in self.onLiveEvent?(provider, method, params) }
        }
    }

    func sendRPC(type: String, payload: [String: Any]) async throws -> [String: Any] {
        guard let task else { throw CodeckAPIError.transport("Agent 尚未连接") }
        let id = allocateRequestId()
        var body = payload
        body["type"] = type
        body["id"] = id
        let data = try JSONSerialization.data(withJSONObject: body)
        guard let text = String(data: data, encoding: .utf8) else {
            throw CodeckAPIError.decodingError("无法编码消息")
        }

        return try await withCheckedThrowingContinuation { continuation in
            storePending(id: id, continuation: continuation)
            task.send(.string(text)) { [weak self] error in
                if let error {
                    if let cont = self?.removePending(id: id) {
                        cont.resume(throwing: CodeckAPIError.transport(error.localizedDescription))
                    }
                }
            }
        }
    }

    private func allocateRequestId() -> Int {
        lock.lock()
        let id = nextRequestId
        nextRequestId += 1
        lock.unlock()
        return id
    }

    private func storePending(id: Int, continuation: CheckedContinuation<[String: Any], Error>) {
        lock.lock()
        pendingRequests[id] = continuation
        lock.unlock()
    }

    private func removePending(id: Int) -> CheckedContinuation<[String: Any], Error>? {
        lock.lock()
        let value = pendingRequests.removeValue(forKey: id)
        lock.unlock()
        return value
    }

    private func failAllPending(message: String) {
        lock.lock()
        let copy = pendingRequests
        pendingRequests.removeAll()
        lock.unlock()
        for (_, cont) in copy {
            cont.resume(throwing: CodeckAPIError.transport(message))
        }
    }
}
