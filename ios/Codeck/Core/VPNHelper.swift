import Foundation
import CFNetwork
import UIKit

struct VPNSnapshot: Equatable {
    let vpnInterfaces: Set<String>
    let hasLoopbackProxy: Bool
    let loopbackProxyEndpoint: String?

    /// Shadowrocket specifically registers a local loopback HTTP/HTTPS/SOCKS proxy on
    /// `127.0.0.1` / `localhost` / `::1` whenever its tunnel is connected.
    /// Checking generic `utun*` interfaces alone causes false positives on iOS system
    /// interfaces (Wi-Fi Calling, iCloud Private Relay, WireGuard, Alilang), which would
    /// mistakenly invoke Shadowrocket when it is NOT connected.
    var isShadowrocketConnected: Bool {
        hasLoopbackProxy
    }

    var diagnosticSummary: String {
        let sr = hasLoopbackProxy
            ? "Shadowrocket 已连接（\(loopbackProxyEndpoint ?? "127.0.0.1")）"
            : "Shadowrocket 未连接"
        let ifaces = vpnInterfaces.isEmpty ? "无" : vpnInterfaces.sorted().joined(separator: ",")
        return "\(sr) · 系统隧道接口：\(ifaces)"
    }
}

enum VPNHelper {
    /// Reads `CFNetworkCopySystemProxySettings()` to detect specifically whether Shadowrocket's
    /// local loopback proxy (`127.0.0.1` / `localhost` / `::1`) is active, alongside any scoped
    /// tunnel interfaces for diagnostics.
    static func vpnSnapshot() -> VPNSnapshot {
        guard let cfDict = CFNetworkCopySystemProxySettings()?.takeRetainedValue() as? [String: Any] else {
            return VPNSnapshot(vpnInterfaces: [], hasLoopbackProxy: false, loopbackProxyEndpoint: nil)
        }
        let vpnPrefixes = ["tap", "tun", "ppp", "ipsec", "utun"]
        var interfaces = Set<String>()
        var endpoint = Self.loopbackProxyEndpoint(in: cfDict)

        if let scoped = cfDict["__SCOPED__"] as? [String: Any] {
            for (key, value) in scoped {
                let lower = key.lowercased()
                if vpnPrefixes.contains(where: { lower.hasPrefix($0) }) {
                    interfaces.insert(lower)
                }
                if endpoint == nil, let sub = value as? [String: Any] {
                    endpoint = Self.loopbackProxyEndpoint(in: sub)
                }
            }
        }
        return VPNSnapshot(
            vpnInterfaces: interfaces,
            hasLoopbackProxy: endpoint != nil,
            loopbackProxyEndpoint: endpoint
        )
    }

    static func isShadowrocketConnected() -> Bool {
        vpnSnapshot().isShadowrocketConnected
    }

    static func diagnosticSummary() -> String {
        vpnSnapshot().diagnosticSummary
    }

    private static func isLoopbackHost(_ raw: String?) -> Bool {
        guard let host = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !host.isEmpty else {
            return false
        }
        return host == "127.0.0.1" || host == "localhost" || host == "::1"
    }

    private static func loopbackProxyEndpoint(in dict: [String: Any]) -> String? {
        let httpOn = (dict["HTTPEnable"] as? NSNumber)?.boolValue ?? false
        if httpOn, let host = dict["HTTPProxy"] as? String, isLoopbackHost(host) {
            let port = (dict["HTTPPort"] as? NSNumber)?.intValue
            return port.map { "\(host):\($0)" } ?? host
        }
        let httpsOn = (dict["HTTPSEnable"] as? NSNumber)?.boolValue ?? false
        if httpsOn, let host = dict["HTTPSProxy"] as? String, isLoopbackHost(host) {
            let port = (dict["HTTPSPort"] as? NSNumber)?.intValue
            return port.map { "\(host):\($0)" } ?? host
        }
        let socksOn = (dict["SOCKSEnable"] as? NSNumber)?.boolValue ?? false
        if socksOn, let host = dict["SOCKSProxy"] as? String, isLoopbackHost(host) {
            let port = (dict["SOCKSPort"] as? NSNumber)?.intValue
            return port.map { "\(host):\($0)" } ?? host
        }
        let pacOn = (dict["ProxyAutoConfigEnable"] as? NSNumber)?.boolValue ?? false
        if pacOn, let pac = dict["ProxyAutoConfigURLString"] as? String {
            let lower = pac.lowercased()
            if lower.contains("127.0.0.1") || lower.contains("localhost") || lower.contains("::1") {
                return "PAC(127.0.0.1)"
            }
        }
        return nil
    }

    static func parseURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let direct = URL(string: trimmed), direct.scheme != nil {
            return direct
        }
        if let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
           let url = URL(string: encoded),
           url.scheme != nil {
            return url
        }
        return nil
    }

    /// Migrates legacy `shadowrocket://close` / `shadowrocket://close?autoclose=true` to
    /// `shadowrocket://disconnect`.
    static func sanitizeLegacyDisconnectURL(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = parseURL(trimmed),
              url.scheme?.lowercased() == "shadowrocket",
              var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return trimmed
        }
        let host = (components.host ?? "").lowercased()
        guard host == "close" || host == "disconnect" else { return trimmed }
        let items = (components.queryItems ?? []).filter { $0.name.lowercased() != "autoclose" }
        components.host = "disconnect"
        components.queryItems = items.isEmpty ? nil : items
        return components.url?.absoluteString ?? "shadowrocket://disconnect"
    }

    /// Prepares the disconnect URL (invoked ONLY when Shadowrocket is verified connected):
    /// - For `shadowrocket://disconnect`: attaches `x-success=codeck://vpn-connect` (WITHOUT `autoclose=true`)
    ///   so Shadowrocket stops the tunnel and returns cleanly to Codeck.
    /// - For `shortcuts://x-callback-url/...`: attaches `x-success=codeck://vpn-connect`.
    static func prepareDisconnectURL(_ raw: String, callbackURL: String = "codeck://vpn-connect") -> URL? {
        let sanitized = sanitizeLegacyDisconnectURL(raw)
        guard let base = parseURL(sanitized) else { return nil }
        let scheme = base.scheme?.lowercased() ?? ""
        if scheme == "shadowrocket",
           var components = URLComponents(url: base, resolvingAgainstBaseURL: false) {
            let host = (components.host ?? "").lowercased()
            if host == "disconnect" {
                var items = (components.queryItems ?? []).filter { $0.name.lowercased() != "autoclose" }
                if !items.contains(where: { $0.name.lowercased() == "x-success" }) {
                    items.append(URLQueryItem(name: "x-success", value: callbackURL))
                }
                components.queryItems = items
                return components.url ?? base
            }
            return base
        }
        if scheme == "shortcuts",
           base.host?.lowercased() == "x-callback-url",
           var components = URLComponents(url: base, resolvingAgainstBaseURL: false) {
            var items = components.queryItems ?? []
            if !items.contains(where: { $0.name.lowercased() == "x-success" }) {
                items.append(URLQueryItem(name: "x-success", value: callbackURL))
            }
            components.queryItems = items
            return components.url ?? base
        }
        return base
    }

    /// Opens Shadowrocket UI cleanly (`shadowrocket://open`) when the user chooses manual close.
    static func manualOpenURL(for disconnectRaw: String) -> URL? {
        guard let base = parseURL(disconnectRaw) else { return nil }
        if base.scheme?.lowercased() == "shadowrocket" {
            return URL(string: "shadowrocket://open")
        }
        return prepareDisconnectURL(disconnectRaw)
    }

    static func isShortcutURL(_ raw: String) -> Bool {
        parseURL(raw)?.scheme?.lowercased() == "shortcuts"
    }

    @MainActor
    static func openExternalURL(_ url: URL) async -> Bool {
        for _ in 0..<20 {
            if UIApplication.shared.applicationState == .active { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        return await UIApplication.shared.open(url)
    }
}
