import SwiftUI
import UIKit
import WebKit

struct SettingsSheetView: View {
    @EnvironmentObject private var store: ShellStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.colorScheme) private var scheme

    @State private var checkingUpdate = false
    @State private var showAddServer = false
    @State private var editingServer: ServerProfile?
    @State private var showSignOutAllConfirm = false

    var body: some View {
        NavigationStack {
            List {
                serversSection
                vpnQuickSection
                preferencesSection
                shellSection
                accountSection
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Codeck 壳设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
            .sheet(isPresented: $showAddServer) {
                ServerEditorSheet(editing: nil, switchImmediately: true) {
                    dismiss()
                }
            }
            .sheet(item: $editingServer) { srv in
                ServerEditorSheet(editing: srv, switchImmediately: srv.id == store.activeProfileId) {
                    dismiss()
                }
            }
            .alert("清除全部服务器？", isPresented: $showSignOutAllConfirm) {
                Button("取消", role: .cancel) {}
                Button("清除全部令牌", role: .destructive) {
                    store.signOutAllServers()
                    dismiss()
                }
            } message: {
                Text("将清除本机钥匙串中保存的所有服务器与访问令牌，不会影响服务器上的任何会话。")
            }
        }
    }

    // MARK: - Multi-Server Management

    private var serversSection: some View {
        Section {
            ForEach(store.profiles) { srv in
                let isActive = srv.id == store.activeProfileId
                HStack(spacing: 12) {
                    Button {
                        if !isActive {
                            store.switchServer(to: srv.id)
                            dismiss()
                        } else {
                            editingServer = srv
                        }
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: isActive ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(isActive ? CodeckTheme.accentColor(scheme) : .secondary)
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text(srv.displayName)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(.primary)
                                    if isActive {
                                        PillBadge(text: "当前", color: CodeckTheme.accentColor(scheme))
                                    }
                                    if let vpn = srv.activeVPNConfig {
                                        PillBadge(text: vpn.displayLabel, color: .blue)
                                    }
                                    if srv.allowInsecureTLS {
                                        PillBadge(text: "允许未知证书", color: CodeckTheme.warningColor(scheme))
                                    } else if let sha = srv.pinnedCertSHA256, !sha.isEmpty {
                                        Image(systemName: "lock.shield.fill")
                                            .font(.caption2)
                                            .foregroundStyle(CodeckTheme.successColor(scheme))
                                    }
                                }
                                Text(srv.baseURL)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    Button {
                        editingServer = srv
                    } label: {
                        Text("编辑/VPN")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(CodeckTheme.accentColor(scheme))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(CodeckTheme.accentSoft(scheme), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("编辑 \(srv.displayName) 与 VPN 设置")
                }
                .padding(.vertical, 2)
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    Button(role: .destructive) {
                        store.removeServer(id: srv.id)
                    } label: {
                        Label("删除", systemImage: "trash")
                    }
                    Button {
                        editingServer = srv
                    } label: {
                        Label("编辑", systemImage: "pencil")
                    }
                    .tint(CodeckTheme.accentColor(scheme))
                }
            }

            Button {
                showAddServer = true
            } label: {
                Label("添加服务器源", systemImage: "plus.circle.fill")
                    .foregroundStyle(CodeckTheme.accentColor(scheme))
            }

            if let profile = store.profile, let sha = profile.pinnedCertSHA256, !sha.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Label("当前服务器自签证书指纹", systemImage: "lock.shield.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CodeckTheme.successColor(scheme))
                    Text(CodeckTLSDelegate.formatFingerprint(sha))
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
            }
        } header: {
            Text("服务器源（多台切换）")
        } footer: {
            Text("界面与功能全部由你连接的 Codeck 服务端实时下发，服务端升级后点左上角刷新即可秒同步，无需频繁重装 App。")
        }
    }

    // MARK: - Current Server VPN Quick Access

    @ViewBuilder
    private var vpnQuickSection: some View {
        if let active = store.profile {
            Section {
                Button {
                    editingServer = active
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "network.badge.shield.half.filled")
                            .font(.title3)
                            .foregroundStyle(active.activeVPNConfig != nil ? Color.blue : CodeckTheme.accentColor(scheme))
                        VStack(alignment: .leading, spacing: 3) {
                            Text("配置「\(active.displayName)」的 VPN")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.primary)
                            if let vpn = active.activeVPNConfig {
                                Text("已开启 \(vpn.displayLabel) · \(vpn.trimmedConnectURL)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            } else {
                                Text("未开启 · 点此一键配置阿里 VPN（alilang://vpn/intranet）")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.tertiary)
                    }
                }
                .buttonStyle(.plain)

                if let vpn = active.activeVPNConfig {
                    Button {
                        dismiss()
                        store.triggerManualVPNSwitch(for: active)
                    } label: {
                        Label("立即切换 \(vpn.displayLabel)", systemImage: "arrow.triangle.2.circlepath.circle")
                            .foregroundStyle(CodeckTheme.accentColor(scheme))
                    }
                }
            } header: {
                Text("VPN 自动切换（按服务器配置）")
            } footer: {
                Text("点击任意服务器右侧的「编辑/VPN」也可单独设置；切换至需 VPN 的服务器不可达时，会自动先关旧 VPN 再跳转阿里 VPN。")
            }
        }
    }

    // MARK: - Security & Experience

    private var preferencesSection: some View {
        Section("安全与体验") {
            Picker("外观主题", selection: $store.appearance) {
                ForEach(AppAppearance.allCases) { mode in
                    Text(mode.label).tag(mode)
                }
            }
            Toggle("面容 ID / 设备密码锁", isOn: $store.biometricLockEnabled)
            Toggle("Inbox 待办系统提醒", isOn: Binding(
                get: { store.localNotificationsEnabled },
                set: { enabled in Task { await store.setNotificationsEnabled(enabled) } }
            ))
            Button {
                clearWebCache()
            } label: {
                Label("清理网页缓存并重载", systemImage: "arrow.triangle.2.circlepath")
            }
        }
    }

    // MARK: - Shell Version & Optional Update

    private var shellSection: some View {
        Section("外壳版本") {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Codeck Shell")
                        .font(.subheadline)
                    Text("v\(store.appVersion)（Build \(store.appBuild)）")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if store.hasAvailableUpdate, let v = store.releaseInfo?.version {
                    PillBadge(text: "有新壳 v\(v)", color: CodeckTheme.accentColor(scheme))
                } else {
                    PillBadge(text: "已是最新", color: CodeckTheme.successColor(scheme))
                }
            }

            Button {
                Task {
                    checkingUpdate = true
                    await store.checkForUpdates(force: true)
                    checkingUpdate = false
                    if !store.hasAvailableUpdate {
                        store.showNotice("当前外壳已是最新版本 v\(store.appVersion)。")
                    }
                }
            } label: {
                HStack {
                    Label("检查外壳更新", systemImage: "sparkles")
                    Spacer()
                    if checkingUpdate { ProgressView().controlSize(.small) }
                }
            }

            if let download = store.releaseInfo?.downloadUrl, let url = URL(string: download) {
                Button {
                    openURL(url)
                } label: {
                    Label("下载最新 .ipa", systemImage: "arrow.down.circle")
                }
            }
        }
    }

    private var accountSection: some View {
        Section {
            Button(role: .destructive) {
                showSignOutAllConfirm = true
            } label: {
                Label("清除全部服务器与令牌", systemImage: "rectangle.portrait.and.arrow.right")
            }
        }
    }

    private func clearWebCache() {
        let types: Set<String> = [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache]
        WKWebsiteDataStore.default().removeData(ofTypes: types, modifiedSince: .distantPast) {
            DispatchQueue.main.async {
                store.showNotice("已清理网页缓存，正在加载最新服务端界面。")
                store.reloadWebView()
                dismiss()
            }
        }
    }
}
