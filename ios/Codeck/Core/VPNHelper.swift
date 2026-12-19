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
    /// either no VPN/proxy remains, the local proxy (Shadowrocket) turned off, or at least one
    /// active tunnel interface disappeared (tolerant of persistent system `utun` interfaces).
    static func didDisconnect(before: VPNSnapshot, after: VPNSnapshot) -> Bool {
        if !before.isActive || !after.isActive {
            return true
        }
        if before.hasLocalProxy && !after.hasLocalProxy {
            return true
        }
        if !before.vpnInterfaces.isEmpty && after.vpnInterfaces.isStrictSubset(of: before.vpnInterfaces) {
            return true
        }
        return false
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

    /// Sanitizes legacy v2.0.5 default `shadowrocket://close?autoclose=true` which bounced back
    /// before Shadowrocket finished stopping its VPN tunnel.
    static func sanitizeLegacyDisconnectURL(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = parseURL(trimmed),
              url.scheme?.lowercased() == "shadowrocket",
              var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return trimmed
        }
        let host = (components.host ?? "").lowercased()
        guard host == "close" || host == "disconnect" else { return trimmed }
        let items = components.queryItems ?? []
        let hasCustomCallback = items.contains { $0.name.lowercased() == "x-success" }
        let hasAutoclose = items.contains { $0.name.lowercased() == "autoclose" }
        guard hasAutoclose && !hasCustomCallback else { return trimmed }
        let remaining = items.filter { $0.name.lowercased() != "autoclose" }
        components.queryItems = remaining.isEmpty ? nil : remaining
        return components.url?.absoluteString ?? "shadowrocket://\(host)"
    }

    /// Prepares the disconnect URL without injecting instant bounce-back parameters into
    /// `shadowrocket://` (instant `autoclose=true&x-success=...` switches back to Codeck before
    /// iOS NetworkExtension finishes tearing down the tunnel, causing Alilang to reject the switch).
    /// For Apple Shortcuts `shortcuts://x-callback-url/...`, ensures `x-success=codeck://vpn-connect`
    /// is present so Shortcuts automatically returns after `设定 VPN` completes.
    static func prepareDisconnectURL(_ raw: String, callbackURL: String = "codeck://vpn-connect") -> URL? {
        let sanitized = sanitizeLegacyDisconnectURL(raw)
        guard let base = parseURL(sanitized) else { return nil }
        let scheme = base.scheme?.lowercased() ?? ""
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

    static func isShortcutURL(_ raw: String) -> Bool {
        parseURL(raw)?.scheme?.lowercased() == "shortcuts"
    }

    @MainActor
    static func openExternalURL(_ url: URL) async -> Bool {
        // Wait briefly on cold launch until the foreground scene is active so UIApplication.open succeeds.
        for _ in 0..<10 {
            if UIApplication.shared.applicationState == .active { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        return await UIApplication.shared.open(url)
    }
}
