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
    private var readyFlag = false
    private var readyWaiters: [UUID: CheckedContinuation<Bool, Never>] = [:]
    private var heartbeatTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var isStopped = true

    var onStateChange: (@MainActor (ConnectionState) -> Void)?
    var onSessionsSnapshot: (@MainActor ([CodeckSession]) -> Void)?
    var onThreadSnapshot: (@MainActor (ThreadPayload, String?) -> Void)?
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
        setReady(false)
        reconnectTask?.cancel()
        heartbeatTask?.cancel()
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
        failAllPending(message: "连接已关闭")
        resolveReadyWaiters(false)
        Task { @MainActor in onStateChange?(.disconnected) }
    }

    func waitUntilReady(timeoutSeconds: Double = 6.0) async -> Bool {
        if isSocketReady() { return true }
        if !isStopped, task == nil, profile != nil {
            openSocket()
        }
        let waiterId = UUID()
        return await withCheckedContinuation { continuation in
            lock.lock()
            if readyFlag {
                lock.unlock()
                continuation.resume(returning: true)
                return
            }
            readyWaiters[waiterId] = continuation
            lock.unlock()

            Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(max(0.2, timeoutSeconds) * 1_000_000_000))
                self?.finishWaiter(id: waiterId, result: false)
            }
        }
    }

    private func isSocketReady() -> Bool {
        lock.lock()
        let ok = readyFlag && task != nil
        lock.unlock()
        return ok
    }

    private func setReady(_ value: Bool) {
        lock.lock()
        readyFlag = value
        lock.unlock()
        if value {
            resolveReadyWaiters(true)
        }
    }

    private func finishWaiter(id: UUID, result: Bool) {
        lock.lock()
        let waiter = readyWaiters.removeValue(forKey: id)
        lock.unlock()
        waiter?.resume(returning: result)
    }

    private func resolveReadyWaiters(_ result: Bool) {
        lock.lock()
        let copy = readyWaiters
        readyWaiters.removeAll()
        lock.unlock()
        for (_, cont) in copy {
            cont.resume(returning: result)
        }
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
        setReady(false)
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
        wsTask.maximumMessageSize = 16 * 1024 * 1024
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
                self.setReady(false)
                self.failAllPending(message: "Agent 连接中断，正在重连…")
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
            try? await Task.sleep(nanoseconds: 2_000_000_000)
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
            setReady(true)
            Task { @MainActor in self.onStateChange?(.connected) }
            return
        }
        if type == "sessionsSnapshot", let snapshot = json["snapshot"] as? [String: Any],
           let sessionsObj = snapshot["sessions"],
           let sessionsData = try? JSONSerialization.data(withJSONObject: sessionsObj),
           let decoded = try? JSONDecoder().decode([CodeckSession].self, from: sessionsData) {
            if !isSocketReady() {
                setReady(true)
                Task { @MainActor in self.onStateChange?(.connected) }
            }
            Task { @MainActor in self.onSessionsSnapshot?(decoded) }
            return
        }
        if type == "threadSnapshot", let threadDict = json["thread"] as? [String: Any] {
            let targetDict = json["target"] as? [String: Any]
            let targetProvider = (targetDict?["provider"] as? String) ?? "codex"
            let targetSession = targetDict?["tmuxSession"] as? String
            let payload = ThreadParser.parseThread(threadDict, fallbackProvider: targetProvider)
            Task { @MainActor in self.onThreadSnapshot?(payload, targetSession) }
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
        if !isSocketReady() {
            let ready = await waitUntilReady(timeoutSeconds: 6.0)
            guard ready else {
                throw CodeckAPIError.transport("Agent 实时通道尚未就绪，请稍后重试")
            }
        }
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
