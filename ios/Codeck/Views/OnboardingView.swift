import SwiftUI

struct OnboardingView: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.colorScheme) private var scheme

    @State private var serverURL = "https://"
    @State private var token = ""
    @State private var isConnecting = false
    @State private var errorMessage: String?
    @State private var pendingCert: ServerCertificateInfo?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 28) {
                    VStack(spacing: 14) {
                        BrandMarkView(size: 64)
                        Text("连接 Codeck")
                            .font(.title.bold())
                        Text("随时在手机上管理服务器上的 Agent 会话、收件箱待办与一键派工。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 16)
                    }
                    .padding(.top, 36)

                    VStack(alignment: .leading, spacing: 16) {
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

                        if let errorMessage {
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "exclamationmark.circle.fill")
                                    .foregroundStyle(CodeckTheme.danger)
                                Text(errorMessage)
                                    .font(.footnote)
                                    .foregroundStyle(CodeckTheme.danger)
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
                    }
                    .codeckCard()

                    VStack(alignment: .leading, spacing: 6) {
                        Label("支持自签证书安全指纹信任", systemImage: "lock.shield")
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
                CertificateTrustSheet(cert: cert) {
                    pendingCert = nil
                    Task { await attemptConnect(pinnedSHA256: cert.sha256) }
                } onCancel: {
                    pendingCert = nil
                }
                .presentationDetents([.medium])
            }
        }
    }

    private func attemptConnect(pinnedSHA256: String?) async {
        isConnecting = true
        errorMessage = nil
        defer { isConnecting = false }
        let profile = ServerProfile(baseURL: serverURL, token: token, pinnedCertSHA256: pinnedSHA256)
        do {
            try await store.connectWithProfile(profile)
        } catch CodeckAPIError.untrustedCertificate(let cert) {
            pendingCert = cert
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

private struct CertificateTrustSheet: View {
    let cert: ServerCertificateInfo
    let onTrust: () -> Void
    let onCancel: () -> Void

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 12) {
                    Image(systemName: "checkmark.shield.fill")
                        .font(.title)
                        .foregroundStyle(CodeckTheme.accent)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("确认服务器自签证书")
                            .font(.headline)
                        Text(cert.host)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }

                Text("此服务器使用未由系统内置 CA 签发的 TLS 证书。确认这是你自己的 Codeck 服务器后，点击下方按钮将其指纹固定到本机钥匙串。")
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

                HStack(spacing: 12) {
                    Button("取消", role: .cancel, action: onCancel)
                        .buttonStyle(.bordered)
                        .frame(maxWidth: .infinity)
                    Button("信任并连接", action: onTrust)
                        .buttonStyle(.borderedProminent)
                        .frame(maxWidth: .infinity)
                }
            }
            .padding(20)
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}
