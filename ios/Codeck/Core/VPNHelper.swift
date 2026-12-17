import Foundation
import CFNetwork
import UIKit

enum VPNHelper {
    /// Checks `CFNetworkCopySystemProxySettings()["__SCOPED__"]` for active VPN tunnel interfaces.
    /// iOS does not expose which specific app owns an active tunnel, so server reachability probing
    /// is always the primary check; this tells us whether a competing VPN (such as Shadowrocket)
    /// is currently active and should be disconnected before launching the target VPN.
    static func hasActiveSystemVPN() -> Bool {
        guard let cfDict = CFNetworkCopySystemProxySettings()?.takeRetainedValue() as? [String: Any],
              let scoped = cfDict["__SCOPED__"] as? [String: Any] else {
            return false
        }
        let vpnPrefixes = ["tap", "tun", "ppp", "ipsec", "utun"]
        for key in scoped.keys {
            let lower = key.lowercased()
            if vpnPrefixes.contains(where: { lower.hasPrefix($0) }) {
                return true
            }
        }
        return false
    }

    static func parseURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let direct = URL(string: trimmed), direct.scheme != nil {
            return direct
        }
        if let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed),
           let url = URL(string: encoded),
           url.scheme != nil {
            return url
        }
        return nil
    }

    /// For Shadowrocket disconnect URLs, appends `autoclose=true` and `x-success=codeck://vpn-connect`
    /// (unless already specified) so Shadowrocket returns directly to Codeck to launch step 2 (Alilang).
    static func decorateDisconnectURL(_ raw: String, callbackURL: String = "codeck://vpn-connect") -> URL? {
        guard let base = parseURL(raw) else { return nil }
        guard base.scheme?.lowercased() == "shadowrocket",
              var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            return base
        }
        var items = components.queryItems ?? []
        if !items.contains(where: { $0.name.lowercased() == "autoclose" }) {
            items.append(URLQueryItem(name: "autoclose", value: "true"))
        }
        if !items.contains(where: { $0.name.lowercased() == "x-success" }) {
            items.append(URLQueryItem(name: "x-success", value: callbackURL))
        }
        components.queryItems = items
        return components.url ?? base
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
