import SwiftUI
import UIKit

struct SettingsView: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.openURL) private var openURL

    @State private var checkingUpdate = false
    @State private var showAddServer = false
    @State private var editingServer: ServerProfile?
    @State private var showSignOutAllConfirm = false

    var body: some View {
        NavigationStack {
            List {
                serversSection
                updateSection
                preferencesSection
                accountSection
            }
            .listStyle(.insetGrouped)
            .navigationTitle("设置")
            .sheet(isPresented: $showAddServer) {
                ServerEditorSheet(editing: nil, switchImmediately: true)
            }
            .sheet(item: $editingServer) { srv in
                ServerEditorSheet(editing: srv, switchImmediately: srv.id == store.activeProfileId)
            }
            .alert("清除全部服务器？", isPresented: $showSignOutAllConfirm) {
                Button("取消", role: .cancel) {}
                Button("清除全部令牌", role: .destructive) {
                    store.signOutAllServers()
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
                        }
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: isActive ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(isActive ? CodeckTheme.accent : .secondary)
                                .font(.body)
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text(srv.displayName)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(.primary)
                                    if isActive {
                                        PillBadge(text: "当前", color: CodeckTheme.accent)
                                    }
                                    if let sha = srv.pinnedCertSHA256, !sha.isEmpty {
                                        Image(systemName: "lock.shield.fill")
                                            .font(.caption2)
                                            .foregroundStyle(CodeckTheme.success)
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
                        Image(systemName: "pencil")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .padding(6)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("编辑 \(srv.displayName)")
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
                    .tint(CodeckTheme.accent)
                }
            }

            Button {
                showAddServer = true
            } label: {
                Label("添加服务器源", systemImage: "plus.circle.fill")
                    .foregroundStyle(CodeckTheme.accent)
            }

            if let profile = store.profile, let sha = profile.pinnedCertSHA256, !sha.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Label("当前服务器自签证书指纹", systemImage: "lock.shield.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CodeckTheme.success)
                    Text(CodeckTLSDelegate.formatFingerprint(sha))
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
            }

            Button {
                Task { await store.refreshAll() }
                store.showNotice("已重新同步会话与收件箱。")
            } label: {
                Label("重新同步当前服务器状态", systemImage: "arrow.clockwise")
            }
        } header: {
            Text("服务器源（支持多台切换）")
        } footer: {
            Text("点击任意服务器即可一键切换，也可在首页「会话」左上角随时切换服务器。")
        }
    }

    // MARK: - Online Update Center

    private var updateSection: some View {
        Section {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text("当前版本")
                        .font(.subheadline)
                    Text("v\(store.appVersion)（Build \(store.appBuild)）")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if store.hasAvailableUpdate, let v = store.releaseInfo?.version {
                    PillBadge(text: "可升级 v\(v)", color: CodeckTheme.accent)
                } else {
                    PillBadge(text: "已是最新", color: CodeckTheme.success)
                }
            }

            Button {
                Task {
                    checkingUpdate = true
                    await store.checkForUpdates(force: true)
                    checkingUpdate = false
                    if !store.hasAvailableUpdate {
                        store.showNotice("当前已是最新版本 v\(store.appVersion)。")
                    }
                }
            } label: {
                HStack {
                    Label("检查在线更新", systemImage: "arrow.triangle.2.circlepath")
                    Spacer()
                    if checkingUpdate { ProgressView().controlSize(.small) }
                }
            }

            if let rel = store.releaseInfo {
                if let notes = rel.changelog, !notes.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("最新发布说明（v\(rel.version ?? store.appVersion)）")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(notes)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(6)
                    }
                    .padding(.vertical, 2)
                }

                if let sidestore = rel.sidestoreAddUrl, let url = URL(string: sidestore) {
                    Button {
                        openURL(url)
                    } label: {
                        Label("通过 SideStore 在线升级", systemImage: "arrow.down.app.fill")
                            .foregroundStyle(CodeckTheme.accent)
                    }
                }

                if let altstore = rel.altstoreAddUrl, let url = URL(string: altstore) {
                    Button {
                        openURL(url)
                    } label: {
                        Label("通过 AltStore 更新源升级", systemImage: "arrow.down.circle")
                    }
                }

                if let download = rel.downloadUrl, let url = URL(string: download) {
                    Button {
                        openURL(url)
                    } label: {
                        Label("直接下载 .ipa（iloader / TrollStore）", systemImage: "safari")
                    }
                }

                if let sourceURL = rel.altstoreSourceUrl {
                    Button {
                        UIPasteboard.general.string = sourceURL
                        store.showNotice("已复制在线更新源地址。")
                    } label: {
                        Label("复制更新源地址", systemImage: "doc.on.doc")
                    }
                }
            }
        } header: {
            Text("在线升级")
        }
    }

    // MARK: - Preferences

    private var preferencesSection: some View {
        Section("安全与体验") {
            Picker("外观模式", selection: $store.appearance) {
                ForEach(AppAppearance.allCases) { mode in
                    Text(mode.label).tag(mode)
                }
            }
            Toggle("面容 ID / 设备密码锁", isOn: $store.biometricLockEnabled)
            Toggle("待办本地提醒", isOn: Binding(
                get: { store.localNotificationsEnabled },
                set: { enabled in Task { await store.setNotificationsEnabled(enabled) } }
            ))
        }
    }

    private var accountSection: some View {
        Section {
            Button(role: .destructive) {
                showSignOutAllConfirm = true
            } label: {
                Label("断开并清除全部服务器令牌", systemImage: "rectangle.portrait.and.arrow.right")
            }
        }
    }
}
