import Foundation
import Security

enum AppAppearance: String, CaseIterable, Identifiable, Codable {
    case system
    case dark
    case light

    var id: String { rawValue }
    var label: String {
        switch self {
        case .system: return "跟随系统"
        case .dark: return "深色"
        case .light: return "浅色"
        }
    }
}

struct ServerVPNConfig: Codable, Equatable {
    static let defaultAlivpnConnectURL = "shortcuts://run-shortcut?name=alivpn"
    static let defaultShadowrocketDisconnectURL = "shadowrocket://disconnect"

    var enabled: Bool = false
    var label: String = "阿里 VPN"
    var disconnectURL: String = ServerVPNConfig.defaultShadowrocketDisconnectURL
    var connectURL: String = ServerVPNConfig.defaultAlivpnConnectURL
    var probeURL: String = ""
    var autoSwitchOnUnreachable: Bool = true

    var displayLabel: String {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "指定 VPN" : trimmed
    }

    var trimmedDisconnectURL: String {
        disconnectURL.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var trimmedConnectURL: String {
        connectURL.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var trimmedProbeURL: String {
        probeURL.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var isConfigured: Bool {
        enabled && !trimmedConnectURL.isEmpty
    }

    init(
        enabled: Bool = false,
        label: String = "阿里 VPN",
        disconnectURL: String = ServerVPNConfig.defaultShadowrocketDisconnectURL,
        connectURL: String = ServerVPNConfig.defaultAlivpnConnectURL,
        probeURL: String = "",
        autoSwitchOnUnreachable: Bool = true
    ) {
        self.enabled = enabled
        self.label = label
        self.disconnectURL = disconnectURL
        self.connectURL = connectURL
        self.probeURL = probeURL
        self.autoSwitchOnUnreachable = autoSwitchOnUnreachable
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = (try? container.decodeIfPresent(Bool.self, forKey: .enabled)) ?? false
        self.label = (try? container.decodeIfPresent(String.self, forKey: .label)) ?? "阿里 VPN"
        let rawDisconnect = (try? container.decodeIfPresent(String.self, forKey: .disconnectURL)) ?? ""
        self.disconnectURL = VPNHelper.sanitizeLegacyDisconnectURL(rawDisconnect)
        self.connectURL = (try? container.decodeIfPresent(String.self, forKey: .connectURL)) ?? ServerVPNConfig.defaultAlivpnConnectURL
        self.probeURL = (try? container.decodeIfPresent(String.self, forKey: .probeURL)) ?? ""
        self.autoSwitchOnUnreachable = (try? container.decodeIfPresent(Bool.self, forKey: .autoSwitchOnUnreachable)) ?? true
    }

    static let alilangAfterShadowrocket = ServerVPNConfig(
        enabled: true,
        label: "阿里 VPN",
        disconnectURL: ServerVPNConfig.defaultShadowrocketDisconnectURL,
        connectURL: ServerVPNConfig.defaultAlivpnConnectURL,
        probeURL: "",
        autoSwitchOnUnreachable: true
    )

    static let alilangViaShortcut = ServerVPNConfig(
        enabled: true,
        label: "阿里 VPN",
        disconnectURL: "",
        connectURL: ServerVPNConfig.defaultAlivpnConnectURL,
        probeURL: "",
        autoSwitchOnUnreachable: true
    )

    static let alilangDirect = ServerVPNConfig(
        enabled: true,
        label: "阿里 VPN",
        disconnectURL: "",
        connectURL: "alilang://vpn/intranet",
        probeURL: "",
        autoSwitchOnUnreachable: true
    )
}

struct ServerProfile: Codable, Equatable, Identifiable {
    let id: UUID
    var name: String
    var baseURL: String
    var token: String
    var pinnedCertSHA256: String?
    var allowInsecureTLS: Bool
    var vpnConfig: ServerVPNConfig?

    init(
        id: UUID = UUID(),
        name: String = "",
        baseURL: String,
        token: String,
        pinnedCertSHA256: String? = nil,
        allowInsecureTLS: Bool = false,
        vpnConfig: ServerVPNConfig? = nil
    ) {
        self.id = id
        self.name = name
        self.baseURL = baseURL
        self.token = token
        self.pinnedCertSHA256 = pinnedCertSHA256
        self.allowInsecureTLS = allowInsecureTLS
        self.vpnConfig = vpnConfig
    }

    var displayName: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if let url = URL(string: baseURL), let host = url.host, !host.isEmpty {
            return host
        }
        return baseURL
    }

    var activeVPNConfig: ServerVPNConfig? {
        guard let vpnConfig, vpnConfig.isConfigured else { return nil }
        return vpnConfig
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? container.decode(UUID.self, forKey: .id)) ?? UUID()
        self.name = (try? container.decode(String.self, forKey: .name)) ?? ""
        self.baseURL = try container.decode(String.self, forKey: .baseURL)
        self.token = try container.decode(String.self, forKey: .token)
        self.pinnedCertSHA256 = try? container.decodeIfPresent(String.self, forKey: .pinnedCertSHA256)
        self.allowInsecureTLS = (try? container.decodeIfPresent(Bool.self, forKey: .allowInsecureTLS)) ?? false
        self.vpnConfig = try? container.decodeIfPresent(ServerVPNConfig.self, forKey: .vpnConfig)
    }
}

struct ServerVault: Codable, Equatable {
    var profiles: [ServerProfile]
    var activeId: UUID?

    var activeProfile: ServerProfile? {
        if let activeId, let match = profiles.first(where: { $0.id == activeId }) {
            return match
        }
        return profiles.first
    }
}

final class KeychainStore {
    static let shared = KeychainStore()
    private let service = "com.codeck.ios.credentials"
    private let legacyProfileAccount = "server-profile-v1"
    private let vaultAccount = "server-vault-v2"

    private init() {}

    func saveVault(_ vault: ServerVault) {
        guard let data = try? JSONEncoder().encode(vault) else { return }
        writeData(data, account: vaultAccount)
    }

    func loadVault() -> ServerVault {
        if let data = readData(account: vaultAccount),
           var vault = try? JSONDecoder().decode(ServerVault.self, from: data) {
            let migrationKey = "codeck.migratedAlivpnTwoStage.v3"
            if !UserDefaults.standard.bool(forKey: migrationKey) {
                var changed = false
                for idx in vault.profiles.indices {
                    if var vpn = vault.profiles[idx].vpnConfig, vpn.enabled {
                        let connectLower = vpn.trimmedConnectURL.lowercased()
                        if connectLower == "alilang://vpn/intranet" || connectLower == ServerVPNConfig.defaultAlivpnConnectURL {
                            if vpn.connectURL != ServerVPNConfig.defaultAlivpnConnectURL {
                                vpn.connectURL = ServerVPNConfig.defaultAlivpnConnectURL
                                changed = true
                            }
                            let discLower = vpn.trimmedDisconnectURL.lowercased()
                            if discLower.isEmpty || discLower.hasPrefix("shadowrocket://") {
                                // Built-in 2-stage Shadowrocket disconnect (disconnect -> close fallback)
                                // before invoking the user's `alivpn` Shortcut (alilang -> wait -> return).
                                if vpn.disconnectURL != ServerVPNConfig.defaultShadowrocketDisconnectURL {
                                    vpn.disconnectURL = ServerVPNConfig.defaultShadowrocketDisconnectURL
                                    changed = true
                                }
                            }
                            vault.profiles[idx].vpnConfig = vpn
                        }
                    }
                }
                if changed {
                    saveVault(vault)
                }
                UserDefaults.standard.set(true, forKey: migrationKey)
            }
            return vault
        }
        if let legacyData = readData(account: legacyProfileAccount),
           let legacy = try? JSONDecoder().decode(ServerProfile.self, from: legacyData) {
            let migrated = ServerVault(profiles: [legacy], activeId: legacy.id)
            saveVault(migrated)
            return migrated
        }
        return ServerVault(profiles: [], activeId: nil)
    }

    func clearAll() {
        deleteData(account: vaultAccount)
        deleteData(account: legacyProfileAccount)
    }

    private func writeData(_ data: Data, account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
        var attributes = query
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(attributes as CFDictionary, nil)
    }

    private func readData(account: String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return nil }
        return data
    }

    private func deleteData(account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
