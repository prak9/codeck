import SwiftUI

struct ShellRootView: View {
    @EnvironmentObject private var store: ShellStore
    @Environment(\.colorScheme) private var scheme

    @State private var isWebLoading = false
    @State private var webError: String?
    @State private var showSettings = false
    @State private var showAddServer = false
    @State private var editingServer: ServerProfile?

    var body: some View {
        VStack(spacing: 0) {
            compactNativeBar
            Divider().overlay(CodeckTheme.border(scheme))

            ZStack {
                if store.cookiesReady, let profile = store.profile, let url = store.activeTargetURL {
                    RemoteWebView(
                        url: url,
                        token: profile.token,
                        cookies: store.activeCookies,
                        appearance: store.appearance,
                        reloadNonce: store.reloadNonce,
                        tlsDelegate: store.tlsDelegate,
                        onLoadingChange: { loading in
                            isWebLoading = loading
                        },
                        onErrorChange: { err in
                            webError = err
                        },
                        onUntrustedCertificate: { cert in
                            store.reportWebViewUntrustedCertificate(cert)
                        }
                    )
                    .id(profile.id)
                    .ignoresSafeArea(edges: .bottom)
                } else {
                    VStack(spacing: 14) {
                        ProgressView()
                        Text(store.connectionStatusText)
                            .font(CodeckTheme.ui(13))
                            .foregroundStyle(CodeckTheme.muted(scheme))
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 28)
                        if let vpn = store.profile?.activeVPNConfig, store.isSwitchingVPN {
                            HStack(spacing: 10) {
                                Button {
                                    store.triggerManualVPNSwitch()
                                } label: {
                                    Label("再次打开 \(vpn.displayLabel)", systemImage: "network.badge.shield.half.filled")
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)

                                Button("已连好，重试") {
                                    webError = nil
                                    store.reloadWebView()
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                            .padding(.top, 4)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(CodeckTheme.surface(scheme))
                }

                if let activeError = store.unreachableError ?? webError {
                    VStack(spacing: 14) {
                        Image(systemName: store.profile?.activeVPNConfig != nil ? "network.badge.shield.half.filled" : "wifi.exclamationmark")
                            .font(.largeTitle)
                            .foregroundStyle(CodeckTheme.accentColor(scheme))
                        Text("无法加载服务器页面")
                            .font(CodeckTheme.ui(15, weight: .semibold))
                            .foregroundStyle(CodeckTheme.ink(scheme))
                        Text(activeError)
                            .font(CodeckTheme.ui(12.5))
                            .foregroundStyle(CodeckTheme.muted(scheme))
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 28)

                        if let vpn = store.profile?.activeVPNConfig {
                            if store.vpnStillActiveWarning != nil {
                                Button {
                                    webError = nil
                                    store.relaunchDisconnectStep()
                                } label: {
                                    Label("去关闭旧 VPN（再自动切 \(vpn.displayLabel)）", systemImage: "power.circle.fill")
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.regular)

                                Button {
                                    webError = nil
                                    store.forceOpenTargetVPNDirectly()
                                } label: {
                                    Label("已确认关闭，直接连 \(vpn.displayLabel)", systemImage: "network.badge.shield.half.filled")
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            } else {
                                Button {
                                    webError = nil
                                    store.triggerManualVPNSwitch()
                                } label: {
                                    Label("切换至 \(vpn.displayLabel)", systemImage: "arrow.triangle.2.circlepath.circle.fill")
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.regular)
                            }
                        }

                        if store.profile?.allowInsecureTLS != true {
                            Button {
                                webError = nil
                                store.enableInsecureTLSForCurrentServer()
                            } label: {
                                Label("允许未知证书并重试", systemImage: "exclamationmark.shield")
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }

                        if store.lastTLSFailedWithoutChallenge,
                           store.profile?.baseURL.lowercased().hasPrefix("https://") == true {
                            Button {
                                webError = nil
                                store.switchCurrentServerToHTTPAndRetry()
                            } label: {
                                Label("改用 http:// 尝试连接", systemImage: "globe")
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }

                        if store.unreachableError != nil {
                            Button("直接尝试加载页面") {
                                webError = nil
                                store.forceOpenWebViewBypassingProbe()
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }

                        HStack(spacing: 12) {
                            Button("重试连接") {
                                self.webError = nil
                                store.reloadWebView()
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)

                            Button("切换服务器") {
                                showSettings = true
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(CodeckTheme.surface(scheme))
                }
            }
        }
        .background(CodeckTheme.drawerSurface(scheme).ignoresSafeArea(edges: .top))
        .sheet(isPresented: $showSettings) {
            SettingsSheetView()
        }
        .sheet(isPresented: $showAddServer) {
            ServerEditorSheet(editing: nil, switchImmediately: true)
        }
        .sheet(item: $editingServer) { srv in
            ServerEditorSheet(editing: srv, switchImmediately: srv.id == store.activeProfileId)
        }
        .sheet(item: $store.pendingCertChallenge) { challenge in
            CertificateTrustSheet(
                cert: challenge.cert,
                onTrust: {
                    webError = nil
                    store.trustPendingCertificate(challenge, allowAllUnknown: false)
                },
                onAllowAllUnknown: {
                    webError = nil
                    store.trustPendingCertificate(challenge, allowAllUnknown: true)
                },
                onCancel: {
                    store.pendingCertChallenge = nil
                    store.unreachableError = "未信任服务器未知证书，可点击下方「允许未知证书并重试」继续连接。"
                }
            )
            .presentationDetents([.medium, .large])
        }
    }

    private var compactNativeBar: some View {
        HStack(spacing: 8) {
            Menu {
                Section("切换服务器") {
                    ForEach(store.profiles) { srv in
                        Button {
                            webError = nil
                            store.switchServer(to: srv.id)
                        } label: {
                            HStack {
                                if let vpn = srv.activeVPNConfig {
                                    Text("\(srv.displayName) · \(vpn.displayLabel)")
                                } else {
                                    Text(srv.displayName)
                                }
                                if srv.id == store.activeProfileId {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                    }
                }
                if let active = store.profile {
                    Divider()
                    if let vpn = active.activeVPNConfig {
                        Button {
                            webError = nil
                            store.triggerManualVPNSwitch()
                        } label: {
                            Label("立即切换 \(vpn.displayLabel)", systemImage: "network.badge.shield.half.filled")
                        }
                    }
                    Button {
                        editingServer = active
                    } label: {
                        Label("编辑当前服务器 / 设置 VPN", systemImage: "slider.horizontal.3")
                    }
                }
                Divider()
                Button {
                    showAddServer = true
                } label: {
                    Label("添加服务器源…", systemImage: "plus.circle")
                }
                Button {
                    showSettings = true
                } label: {
                    Label("管理服务器与设置", systemImage: "gearshape")
                }
            } label: {
                HStack(spacing: 6) {
                    PresenceDot(
                        color: store.serverReachable ? CodeckTheme.successColor(scheme) : CodeckTheme.warningColor(scheme),
                        size: 6.5
                    )
                    Text(store.profile?.displayName ?? "Codeck")
                        .font(CodeckTheme.ui(12.5, weight: .semibold))
                        .foregroundStyle(CodeckTheme.ink(scheme))
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(CodeckTheme.subtle(scheme))
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(CodeckTheme.elevated(scheme), in: Capsule())
                .overlay(Capsule().stroke(CodeckTheme.border(scheme), lineWidth: 1))
            }

            Spacer(minLength: 4)

            if isWebLoading {
                ProgressView()
                    .controlSize(.mini)
                    .padding(.trailing, 2)
            }

            Button {
                webError = nil
                store.toggleMode()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: store.mode == .remote ? "terminal" : "bubble.left.and.bubble.right")
                        .font(.system(size: 11.5, weight: .medium))
                    Text(store.mode == .remote ? "终端" : "Remote")
                        .font(CodeckTheme.ui(11.5, weight: .medium))
                }
                .foregroundStyle(CodeckTheme.muted(scheme))
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(CodeckTheme.elevated(scheme), in: Capsule())
                .overlay(Capsule().stroke(CodeckTheme.border(scheme), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("切换 Remote 与终端模式")

            Button {
                webError = nil
                store.reloadWebView()
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(CodeckTheme.muted(scheme))
                    .frame(width: 30, height: 30)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("刷新页面")

            Button {
                showSettings = true
            } label: {
                ZStack(alignment: .topTrailing) {
                    Image(systemName: "gearshape")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(CodeckTheme.muted(scheme))
                        .frame(width: 30, height: 30)
                    if store.hasAvailableUpdate {
                        Circle()
                            .fill(CodeckTheme.accentColor(scheme))
                            .frame(width: 7, height: 7)
                            .offset(x: -3, y: 4)
                    }
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("外壳设置与服务器管理")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(CodeckTheme.drawerSurface(scheme))
    }
}
