import Foundation
import Security
import CryptoKit

struct ServerCertificateInfo: Identifiable, Equatable {
    let id = UUID()
    let host: String
    let commonName: String
    let sha256: String
    let formattedFingerprint: String
}

final class CodeckTLSDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate {
    private let lock = NSLock()
    private var _pinnedHost: String?
    private var _pinnedSHA256: String?
    private var _allowInsecure = false
    private var _lastUntrustedCert: ServerCertificateInfo?
    private var _lastChallengeSummary: String = "none"

    func configure(host: String?, pinnedSHA256: String?, allowInsecure: Bool = false) {
        lock.lock()
        _pinnedHost = host?.lowercased()
        _pinnedSHA256 = pinnedSHA256?.lowercased().replacingOccurrences(of: ":", with: "")
        _allowInsecure = allowInsecure
        lock.unlock()
    }

    func resetChallengeTrace() {
        lock.lock()
        _lastChallengeSummary = "none"
        lock.unlock()
    }

    func lastChallengeSummary() -> String {
        lock.lock()
        let summary = _lastChallengeSummary
        lock.unlock()
        return summary
    }

    func consumeUntrustedCertificate() -> ServerCertificateInfo? {
        lock.lock()
        let cert = _lastUntrustedCert
        _lastUntrustedCert = nil
        lock.unlock()
        return cert
    }

    static func sha256Hex(for trust: SecTrust) -> (sha256: String, commonName: String)? {
        guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first else {
            return nil
        }
        let data = SecCertificateCopyData(leaf) as Data
        let digest = SHA256.hash(data: data)
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        var cfName: CFString?
        SecCertificateCopyCommonName(leaf, &cfName)
        let cn = (cfName as String?) ?? "Codeck Server"
        return (hex, cn)
    }

    static func formatFingerprint(_ hex: String) -> String {
        let upper = hex.uppercased()
        var groups: [String] = []
        var idx = upper.startIndex
        while idx < upper.endIndex {
            let next = upper.index(idx, offsetBy: 2, limitedBy: upper.endIndex) ?? upper.endIndex
            groups.append(String(upper[idx..<next]))
            idx = next
        }
        return groups.joined(separator: ":")
    }

    static func certInfo(for trust: SecTrust, host: String) -> ServerCertificateInfo? {
        guard let info = sha256Hex(for: trust) else { return nil }
        return ServerCertificateInfo(
            host: host,
            commonName: info.commonName,
            sha256: info.sha256,
            formattedFingerprint: formatFingerprint(info.sha256)
        )
    }

    func shouldTrust(trust: SecTrust, host: String) -> Bool {
        lock.lock()
        let allowInsecure = _allowInsecure
        let pinnedHost = _pinnedHost
        let pinnedSHA = _pinnedSHA256
        lock.unlock()

        if allowInsecure {
            return true
        }

        if let pinnedSHA, !pinnedSHA.isEmpty,
           (pinnedHost == nil || pinnedHost == host.lowercased()),
           let certInfo = Self.sha256Hex(for: trust),
           certInfo.sha256 == pinnedSHA {
            return true
        }
        return false
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        handleChallenge(challenge, completionHandler: completionHandler)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        handleChallenge(challenge, completionHandler: completionHandler)
    }

    private func handleChallenge(
        _ challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let method = challenge.protectionSpace.authenticationMethod
        let host = challenge.protectionSpace.host
        lock.lock()
        _lastChallengeSummary = "\(method)@\(host)#\(challenge.previousFailureCount)"
        lock.unlock()

        guard method == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }

        if challenge.previousFailureCount > 0 {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }

        if shouldTrust(trust: trust, host: host) {
            completionHandler(.useCredential, URLCredential(trust: trust))
            return
        }

        var error: CFError?
        if SecTrustEvaluateWithError(trust, &error) {
            completionHandler(.performDefaultHandling, nil)
            return
        }

        if let info = Self.sha256Hex(for: trust) {
            lock.lock()
            _lastUntrustedCert = ServerCertificateInfo(
                host: host,
                commonName: info.commonName,
                sha256: info.sha256,
                formattedFingerprint: Self.formatFingerprint(info.sha256)
            )
            lock.unlock()
        }
        completionHandler(.cancelAuthenticationChallenge, nil)
    }
}
