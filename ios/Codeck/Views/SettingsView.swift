import SwiftUI
import UIKit

struct SettingsView: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.openURL) private var openURL

    @State private var checkingUpdate = false
    @State private var showSignOutConfirm = false

    var body: some View {
        NavigationStack {
            List {
                updateSection
                connectionSection
                preferencesSection
                accountSection
            }
            .listStyle(.insetGrouped)
            .navigationTitle("设置")
            .alert("退出当前服务器？", isPresented: $showSignOutConfirm) {
                Button("取消", role: .cancel) {}
                Button("退出并清除令牌", role: .destructive) {
                    store.signOut()
                }
            } message: {
                Text("将清除本机钥匙串中的访问令牌与证书信任记录，不会影响服务器上的任何会话。")
            }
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
                        Label("通过 SideStore 在线升级（推荐）", systemImage: "arrow.down.app.fill")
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
                        Label("直接下载 .ipa（TrollStore / 自签）", systemImage: "safari")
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
        } footer: {
            Text("在 SideStore 添加 Codeck 更新源后，每次发版均可在手机端一键在线更新，并在 Wi-Fi 下自动续签。")
        }
    }

    // MARK: - Server Connection

    private var connectionSection: some View {
        Section("服务器连接") {
            if let profile = store.profile {
                LabeledContent("地址") {
                    Text(profile.baseURL)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                if let sha = profile.pinnedCertSHA256, !sha.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Label("已绑定自签证书指纹", systemImage: "lock.shield.fill")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(CodeckTheme.success)
                        Text(CodeckTLSDelegate.formatFingerprint(sha))
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                }
            }
            Button {
                Task { await store.refreshAll() }
                store.showNotice("已重新同步会话与收件箱。")
            } label: {
                Label("重新同步全部状态", systemImage: "arrow.clockwise")
            }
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
                showSignOutConfirm = true
            } label: {
                Label("断开并清除本机令牌", systemImage: "rectangle.portrait.and.arrow.right")
            }
        }
    }
}
