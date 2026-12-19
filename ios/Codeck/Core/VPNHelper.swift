import Foundation
import CFNetwork
import UIKit

struct VPNSnapshot: Equatable {
    let vpnInterfaces: Set<String>
    let hasLocalProxy: Bool

    var isActive: Bool {
        !vpnInterfaces.isEmpty || hasLocalProxy
    }
}

enum VPNHelper {
    /// Reads `CFNetworkCopySystemProxySettings()` to capture both active VPN tunnel interfaces
    /// (`utun*`/`tun*`/`tap*`/`ppp*`/`ipsec*`) and local proxy flags (Shadowrocket registers a
    /// local HTTP/SOCKS proxy on `127.0.0.1` whenever its tunnel is running).
    static func vpnSnapshot() -> VPNSnapshot {
        guard let cfDict = CFNetworkCopySystemProxySettings()?.takeRetainedValue() as? [String: Any] else {
            return VPNSnapshot(vpnInterfaces: [], hasLocalProxy: false)
        }
        let vpnPrefixes = ["tap", "tun", "ppp", "ipsec", "utun"]
        var interfaces = Set<String>()
        var hasProxy = Self.dictHasActiveProxy(cfDict)

        if let scoped = cfDict["__SCOPED__"] as? [String: Any] {
            for (key, value) in scoped {
                let lower = key.lowercased()
                if vpnPrefixes.contains(where: { lower.hasPrefix($0) }) {
                    interfaces.insert(lower)
                }
                if let sub = value as? [String: Any], Self.dictHasActiveProxy(sub) {
                    hasProxy = true
                }
            }
        }
        return VPNSnapshot(vpnInterfaces: interfaces, hasLocalProxy: hasProxy)
    }

    static func hasActiveSystemVPN() -> Bool {
        vpnSnapshot().isActive
    }

    /// Returns true once the competing VPN present in `before` has demonstrably torn down:
    /// - If `after` has no active VPN interfaces AND no active local proxy -> true.
    /// - Otherwise (e.g., an unrelated OS `utun` persists), require BOTH:
    ///   (1) if `before` had a local proxy (Shadowrocket 127.0.0.1), `after` must NOT have one;
    ///   (2) if `before` had VPN tunnel interfaces, at least one interface must have disappeared.
    static func didDisconnect(before: VPNSnapshot, after: VPNSnapshot) -> Bool {
        if !before.isActive || !after.isActive {
            return true
        }
        let proxyCleared = !before.hasLocalProxy || !after.hasLocalProxy
        let ifaceDropped = before.vpnInterfaces.isEmpty || after.vpnInterfaces.isStrictSubset(of: before.vpnInterfaces)
        if before.hasLocalProxy && !before.vpnInterfaces.isEmpty {
            return proxyCleared && ifaceDropped
        }
        return proxyCleared && ifaceDropped && (before.hasLocalProxy || !before.vpnInterfaces.isEmpty)
    }

    private static func dictHasActiveProxy(_ dict: [String: Any]) -> Bool {
        let httpOn = (dict["HTTPEnable"] as? NSNumber)?.boolValue ?? false
        let httpsOn = (dict["HTTPSEnable"] as? NSNumber)?.boolValue ?? false
        let socksOn = (dict["SOCKSEnable"] as? NSNumber)?.boolValue ?? false
        if httpOn || httpsOn || socksOn {
            return true
        }
        if let host = dict["HTTPProxy"] as? String, !host.isEmpty {
            return true
        }
        if let host = dict["SOCKSProxy"] as? String, !host.isEmpty {
            return true
        }
        return false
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
    /// `shadowrocket://disconnect`. In Shadowrocket, `close` exits/suspends the app straight to
    /// the iOS Home Screen when invoked without a callback (appearing as if Codeck exited),
    /// whereas `disconnect` stops the VPN tunnel cleanly.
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

    /// Prepares the disconnect URL:
    /// - For `shadowrocket://disconnect`: attaches `x-success=codeck://vpn-connect` (WITHOUT
    ///   `autoclose=true`) so Shadowrocket disconnects and returns to Codeck instead of exiting
    ///   to the Home Screen, while Codeck waits up to 4.5s verifying the tunnel actually dropped.
    /// - For Apple Shortcuts `shortcuts://x-callback-url/...`: attaches `x-success=codeck://vpn-connect`
    ///   so Shortcuts automatically returns after `设定 VPN` completes.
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

    /// Secondary Shadowrocket disconnect URL (`shadowrocket://close?x-success=codeck://vpn-connect`,
    /// WITHOUT `autoclose=true`) used automatically as Stage 2 if Stage 1 (`disconnect`) did not
    /// tear down the tunnel (e.g., when Shadowrocket was cold-started from suspension).
    static func secondaryShadowrocketDisconnectURL(
        for disconnectRaw: String,
        callbackURL: String = "codeck://vpn-connect"
    ) -> URL? {
        guard let base = parseURL(disconnectRaw),
              base.scheme?.lowercased() == "shadowrocket" else {
            return nil
        }
        var components = URLComponents()
        components.scheme = "shadowrocket"
        components.host = "close"
        components.queryItems = [URLQueryItem(name: "x-success", value: callbackURL)]
        return components.url
    }

    /// Opens Shadowrocket UI cleanly (without `close`/`autoclose`/`x-success`) when automatic
    /// disconnect did not tear down the tunnel (e.g., Connect On Demand is enabled) so the user
    /// can flip the switch manually and tap `◀ Codeck` to continue.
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
        // Wait briefly on cold launch or return transition until the foreground scene is active.
        for _ in 0..<20 {
            if UIApplication.shared.applicationState == .active { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        return await UIApplication.shared.open(url)
    }
}
