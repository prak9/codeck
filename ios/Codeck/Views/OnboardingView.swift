import SwiftUI

struct OnboardingView: View {
    @EnvironmentObject private var store: ShellStore
    @Environment(\.colorScheme) private var scheme

    @State private var serverName = ""
    @State private var serverURL = "https://"
    @State private var token = ""
    @State private var allowInsecureTLS = false
    @State private var vpnEnabled = false
    @State private var vpnLabel = "阿里 VPN"
    @State private var vpnDisconnectURL = ServerVPNConfig.defaultShadowrocketDisconnectURL
    @State private var vpnConnectURL = ServerVPNConfig.defaultAlivpnConnectURL
    @State private var vpnProbeURL = ""
    @State private var vpnAutoSwitch = true
    @State private var isConnecting = false
    @State private var errorMessage: String?
    @State private var pendingCert: ServerCertificateInfo?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 26) {
                    VStack(spacing: 14) {
                        BrandMarkView(size: 64)
                        Text("连接 Codeck")
                            .font(.title.bold())
                        Text("随时在手机上管理多台服务器的 Agent 会话、收件箱待办与一键派工。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 16)
                    }
                    .padding(.top, 32)

                    VStack(alignment: .leading, spacing: 16) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("服务器名称（可选）")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                            TextField("例如：主力服务器 / 阿里内网机", text: $serverName)
                                .padding(13)
                                .background(CodeckTheme.elevated(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }

                        VStack(alignment: .leading, spacing: 6) {
                            Text("服务器地址")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                            TextField("https://your-server:4310", text: $serverURL)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .keyboardType(.URL)
                                .padding(13)
                                .background(CodeckTheme.elevated(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }

                        VStack(alignment: .leading, spacing: 6) {
                            Text("Owner 访问令牌")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                            SecureField("输入服务启动时的访问令牌", text: $token)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .padding(13)
                                .background(CodeckTheme.elevated(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }

                        Divider()

                        Toggle(isOn: $allowInsecureTLS) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("允许未知 / 自签名证书（忽略 TLS 错误）")
                                    .font(.subheadline.weight(.medium))
                                Text("内网 / VPN 服务器使用自签或企业内部证书时建议开启")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }

                        Toggle(isOn: $vpnEnabled) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("需要切换指定 VPN（如阿里 VPN）")
                                    .font(.subheadline.weight(.medium))
                                Text("无法直连时自动先关闭旧 VPN 并跳转连接")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }

                        if vpnEnabled {
                            VStack(alignment: .leading, spacing: 10) {
                                HStack(spacing: 8) {
                                    Button("小火箭 + alivpn（推荐）") {
                                        vpnLabel = "阿里 VPN"
                                        vpnDisconnectURL = ServerVPNConfig.defaultShadowrocketDisconnectURL
                                        vpnConnectURL = ServerVPNConfig.defaultAlivpnConnectURL
                                        vpnAutoSwitch = true
                                        allowInsecureTLS = true
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.mini)

                                    Button("仅 alivpn") {
                                        vpnLabel = "阿里 VPN"
                                        vpnDisconnectURL = ""
                                        vpnConnectURL = ServerVPNConfig.defaultAlivpnConnectURL
                                        vpnAutoSwitch = true
                                        allowInsecureTLS = true
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.mini)
                                }

                                TextField("目标 VPN 跳转链接", text: $vpnConnectURL)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .font(.footnote)
                                    .padding(11)
                                    .background(CodeckTheme.elevated(scheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                                TextField("先关闭旧 VPN 链接（可选，如 shadowrocket://disconnect）", text: $vpnDisconnectURL)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .font(.footnote)
                                    .padding(11)
                                    .background(CodeckTheme.elevated(scheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            }
                        }

                        if let errorMessage {
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "exclamationmark.circle.fill")
                                    .foregroundStyle(CodeckTheme.dangerColor(scheme))
                                Text(errorMessage)
                                    .font(.footnote)
                                    .foregroundStyle(CodeckTheme.dangerColor(scheme))
                            }
                        }

                        Button {
                            Task { await attemptConnect(pinnedSHA256: nil) }
                        } label: {
                            HStack {
                                if isConnecting { ProgressView().tint(.white) }
                                Text(isConnecting ? "正在验证连接…" : "验证并连接")
                                    .font(.headline)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 14)
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(isConnecting || serverURL.trimmingCharacters(in: .whitespaces).isEmpty || token.trimmingCharacters(in: .whitespaces).isEmpty)

                        if vpnEnabled && !vpnConnectURL.trimmingCharacters(in: .whitespaces).isEmpty {
                            Button {
                                store.saveServerWithoutProbe(buildProfile(pinnedSHA256: nil), switchToIt: true)
                            } label: {
                                Label("直接保存并自动跳转 \(vpnLabel.isEmpty ? "VPN" : vpnLabel)", systemImage: "network.badge.shield.half.filled")
                                    .font(.subheadline.weight(.medium))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 8)
                            }
                            .buttonStyle(.bordered)
                            .disabled(isConnecting || serverURL.trimmingCharacters(in: .whitespaces).isEmpty || token.trimmingCharacters(in: .whitespaces).isEmpty)
                        }
                    }
                    .codeckCard()

                    VStack(alignment: .leading, spacing: 6) {
                        Label("支持多服务器切换、VPN 自动跳转与自签证书指纹信任", systemImage: "lock.shield")
                            .font(.caption.weight(.semibold))
                        Text("若你的 Codeck 使用 ~/.codeck 自动生成的自签名 TLS 证书，首次连接时会展示 SHA-256 指纹，确认后将绑定至本机钥匙串。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 6)
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 32)
            }
            .background(CodeckTheme.surface(scheme).ignoresSafeArea())
            .sheet(item: $pendingCert) { cert in
                CertificateTrustSheet(
                    cert: cert,
                    onTrust: {
                        pendingCert = nil
                        Task { await attemptConnect(pinnedSHA256: cert.sha256) }
                    },
                    onAllowAllUnknown: {
                        allowInsecureTLS = true
                        pendingCert = nil
                        Task { await attemptConnect(pinnedSHA256: cert.sha256) }
                    },
                    onCancel: {
                        pendingCert = nil
                    }
                )
                .presentationDetents([.medium])
            }
        }
    }

    private func buildProfile(pinnedSHA256: String?) -> ServerProfile {
        let vpn: ServerVPNConfig? = vpnEnabled
            ? ServerVPNConfig(
                enabled: true,
                label: vpnLabel,
                disconnectURL: vpnDisconnectURL,
                connectURL: vpnConnectURL,
                probeURL: vpnProbeURL,
                autoSwitchOnUnreachable: vpnAutoSwitch
            )
            : nil
        return ServerProfile(
            name: serverName,
            baseURL: serverURL,
            token: token,
            pinnedCertSHA256: pinnedSHA256,
            allowInsecureTLS: allowInsecureTLS,
            vpnConfig: vpn
        )
    }

    private func attemptConnect(pinnedSHA256: String?) async {
        isConnecting = true
        errorMessage = nil
        defer { isConnecting = false }
        let profile = buildProfile(pinnedSHA256: pinnedSHA256)
        do {
            try await store.saveAndConnectServer(profile, switchToIt: true)
        } catch ShellAPIError.untrustedCertificate(let cert) {
            pendingCert = cert
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct ServerEditorSheet: View {
    @EnvironmentObject private var store: ShellStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    let editing: ServerProfile?
    var switchImmediately: Bool = true
    var onSavedAndSwitched: (() -> Void)? = nil

    @State private var name = ""
    @State private var baseURL = "https://"
    @State private var token = ""
    @State private var allowInsecureTLS = false
    @State private var vpnEnabled = false
    @State private var vpnLabel = "阿里 VPN"
    @State private var vpnDisconnectURL = ServerVPNConfig.defaultShadowrocketDisconnectURL
    @State private var vpnConnectURL = ServerVPNConfig.defaultAlivpnConnectURL
    @State private var vpnProbeURL = ""
    @State private var vpnAutoSwitch = true
    @State private var isSaving = false
    @State private var errorMessage: String?
    @State private var pendingCert: ServerCertificateInfo?

    private var canSave: Bool {
        !isSaving
            && !baseURL.trimmingCharacters(in: .whitespaces).isEmpty
            && !token.trimmingCharacters(in: .whitespaces).isEmpty
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("服务器信息") {
                    TextField("名称（如：主力服务器 / 阿里内网机）", text: $name)
                    TextField("地址（https://host:4310）", text: $baseURL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    SecureField("Owner 访问令牌", text: $token)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }

                Section {
                    Toggle("允许未知 / 自签名证书（忽略 TLS 错误）", isOn: $allowInsecureTLS)
                } header: {
                    Text("TLS 证书")
                } footer: {
                    Text("若该服务器位于企业内网 / VPN 后，或使用自签名、内部 CA、IP 证书导致 TLS 校验失败，开启此开关即可直接放行。")
                }

                Section {
                    Toggle("需要指定 VPN 才能访问", isOn: $vpnEnabled)

                    if vpnEnabled {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("快捷预设")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            HStack(spacing: 8) {
                                Button("小火箭+alivpn") {
                                    vpnLabel = "阿里 VPN"
                                    vpnDisconnectURL = ServerVPNConfig.defaultShadowrocketDisconnectURL
                                    vpnConnectURL = ServerVPNConfig.defaultAlivpnConnectURL
                                    vpnAutoSwitch = true
                                    allowInsecureTLS = true
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)

                                Button("仅 alivpn") {
                                    vpnLabel = "阿里 VPN"
                                    vpnDisconnectURL = ""
                                    vpnConnectURL = ServerVPNConfig.defaultAlivpnConnectURL
                                    vpnAutoSwitch = true
                                    allowInsecureTLS = true
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)

                                Button("直连 alilang") {
                                    vpnLabel = "阿里 VPN"
                                    vpnDisconnectURL = ServerVPNConfig.defaultShadowrocketDisconnectURL
                                    vpnConnectURL = "alilang://vpn/intranet"
                                    vpnAutoSwitch = true
                                    allowInsecureTLS = true
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                        }
                        .padding(.vertical, 2)

                        TextField("VPN 名称（如：阿里 VPN）", text: $vpnLabel)

                        TextField("目标 VPN 链接（默认 shortcuts://run-shortcut?name=alivpn）", text: $vpnConnectURL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)

                        TextField("先关闭旧 VPN（可选，如 shadowrocket://disconnect）", text: $vpnDisconnectURL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)

                        TextField("VPN 连通检测地址（留空默认探测本服务器）", text: $vpnProbeURL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)

                        Toggle("切到该服务器不可达时自动跳转", isOn: $vpnAutoSwitch)
                    }
                } header: {
                    Text("VPN 自动切换")
                } footer: {
                    Text("固定两步流程：1. 精准检测 Shadowrocket 本地代理（127.0.0.1）是否连接，仅在已连接时关闭一次（未连接绝不触碰小火箭）；2. 检测阿里 VPN / 内网是否已连通，未连通才调用 alivpn 快捷指令连阿里郎并自动切回 Codeck。\n当前检测：\(VPNHelper.diagnosticSummary())")
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(CodeckTheme.dangerColor(scheme))
                    }
                }

                if vpnEnabled || allowInsecureTLS {
                    Section {
                        Button {
                            store.saveServerWithoutProbe(buildCandidate(pinnedSHA256: editing?.pinnedCertSHA256), switchToIt: switchImmediately)
                            dismiss()
                            if switchImmediately {
                                onSavedAndSwitched?()
                            }
                        } label: {
                            Label(
                                switchImmediately ? "保存并立即检测 / 连接" : "仅保存配置（跳过当前连通校验）",
                                systemImage: "network.badge.shield.half.filled"
                            )
                            .foregroundStyle(CodeckTheme.accentColor(scheme))
                        }
                        .disabled(!canSave)
                    } footer: {
                        Text("当前若尚未连上内网 VPN，可直接点此保存；切到该服务器时会自动拉起 VPN 并按以上 TLS 设置建立连接。")
                    }
                }
            }
            .navigationTitle(editing == nil ? "添加服务器" : "编辑服务器")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSaving ? "验证中…" : "保存并连接") {
                        Task { await save(pinnedSHA256: editing?.pinnedCertSHA256) }
                    }
                    .disabled(!canSave)
                }
            }
            .onAppear {
                if let editing {
                    name = editing.name
                    baseURL = editing.baseURL
                    token = editing.token
                    allowInsecureTLS = editing.allowInsecureTLS
                    if let vpn = editing.vpnConfig {
                        vpnEnabled = vpn.enabled
                        vpnLabel = vpn.label.isEmpty ? "阿里 VPN" : vpn.label
                        vpnDisconnectURL = vpn.disconnectURL
                        vpnConnectURL = vpn.connectURL.isEmpty ? ServerVPNConfig.defaultAlivpnConnectURL : vpn.connectURL
                        vpnProbeURL = vpn.probeURL
                        vpnAutoSwitch = vpn.autoSwitchOnUnreachable
                    }
                }
            }
            .sheet(item: $pendingCert) { cert in
                CertificateTrustSheet(
                    cert: cert,
                    onTrust: {
                        pendingCert = nil
                        Task { await save(pinnedSHA256: cert.sha256) }
                    },
                    onAllowAllUnknown: {
                        allowInsecureTLS = true
                        pendingCert = nil
                        Task { await save(pinnedSHA256: cert.sha256) }
                    },
                    onCancel: {
                        pendingCert = nil
                    }
                )
                .presentationDetents([.medium])
            }
        }
    }

    private func buildCandidate(pinnedSHA256: String?) -> ServerProfile {
        let vpn: ServerVPNConfig? = vpnEnabled
            ? ServerVPNConfig(
                enabled: true,
                label: vpnLabel,
                disconnectURL: vpnDisconnectURL,
                connectURL: vpnConnectURL,
                probeURL: vpnProbeURL,
                autoSwitchOnUnreachable: vpnAutoSwitch
            )
            : nil
        return ServerProfile(
            id: editing?.id ?? UUID(),
            name: name,
            baseURL: baseURL,
            token: token,
            pinnedCertSHA256: pinnedSHA256,
            allowInsecureTLS: allowInsecureTLS,
            vpnConfig: vpn
        )
    }

    private func save(pinnedSHA256: String?) async {
        isSaving = true
        errorMessage = nil
        defer { isSaving = false }
        let candidate = buildCandidate(pinnedSHA256: pinnedSHA256)
        do {
            try await store.saveAndConnectServer(candidate, switchToIt: switchImmediately)
            dismiss()
            if switchImmediately {
                onSavedAndSwitched?()
            }
        } catch ShellAPIError.untrustedCertificate(let cert) {
            pendingCert = cert
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct CertificateTrustSheet: View {
    let cert: ServerCertificateInfo
    let onTrust: () -> Void
    var onAllowAllUnknown: (() -> Void)? = nil
    let onCancel: () -> Void

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 12) {
                    Image(systemName: "checkmark.shield.fill")
                        .font(.title)
                        .foregroundStyle(CodeckTheme.accent)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("确认服务器未知 / 自签证书")
                            .font(.headline)
                        Text(cert.host)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }

                Text("此服务器使用未由系统内置 CA 签发的 TLS 证书（自签或企业内网证书）。确认是你自己的服务器后，可固定当前指纹，或直接允许该服务器的所有未知证书。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)

                VStack(alignment: .leading, spacing: 6) {
                    Text("SHA-256 指纹")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text(cert.formattedFingerprint)
                        .font(.system(.caption, design: .monospaced))
                        .textSelection(.enabled)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.secondary.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                }

                Spacer()

                VStack(spacing: 10) {
                    if let onAllowAllUnknown {
                        Button("允许该服务器所有未知证书（推荐内网/VPN）", action: onAllowAllUnknown)
                            .buttonStyle(.borderedProminent)
                            .frame(maxWidth: .infinity)
                    }

                    HStack(spacing: 12) {
                        Button("取消", role: .cancel, action: onCancel)
                            .buttonStyle(.bordered)
                            .frame(maxWidth: .infinity)
                        Button("仅信任此指纹", action: onTrust)
                            .buttonStyle(.bordered)
                            .frame(maxWidth: .infinity)
                    }
                }
            }
            .padding(20)
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}
