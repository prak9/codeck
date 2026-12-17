import SwiftUI
import UIKit

struct WorkstationView: View {
    @EnvironmentObject private var store: CodeckStore

    @State private var selectedPage: PublishedPage?
    @State private var shareURLItem: ShareableURL?
    @State private var busyId: String?

    var body: some View {
        NavigationStack {
            List {
                botsSection
                automationsSection
                pagesSection
            }
            .listStyle(.insetGrouped)
            .navigationTitle("工作台")
            .refreshable {
                await store.refreshWorkstation()
            }
            .sheet(item: $selectedPage) { page in
                let encoded = page.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? page.id
                AuthenticatedWebSheet(title: page.title, path: "/pages/\(encoded)")
            }
            .sheet(item: $shareURLItem) { item in
                ActivityShareSheet(items: [item.url])
                    .presentationDetents([.medium])
            }
        }
    }

    private var botsSection: some View {
        Section("Bots") {
            let bots = store.workstationOverview?.bots ?? []
            if bots.isEmpty {
                Text("暂无已绑定的 Bot。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(bots) { bot in
                    Button {
                        store.openSessionInChat(name: bot.target.session)
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "cpu.fill")
                                .foregroundStyle(CodeckTheme.accent)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(bot.name)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.primary)
                                Text(bot.purpose.isEmpty ? "主会话：\(bot.target.session)" : bot.purpose)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                    }
                }
            }
        }
    }

    private var automationsSection: some View {
        Section("Automations") {
            if store.automations.isEmpty {
                Text("暂无自动化规则。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(store.automations) { rule in
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(rule.reason)
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(2)
                            Spacer()
                            PillBadge(
                                text: rule.status == "active" ? "已启用" : rule.status == "paused" ? "已暂停" : rule.status,
                                color: rule.status == "active" ? CodeckTheme.success : .secondary
                            )
                        }
                        Text([rule.sessionName ?? rule.cwd, rule.lastStatus].compactMap { $0 }.joined(separator: " · "))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        HStack(spacing: 10) {
                            Button(rule.status == "active" ? "暂停" : "启用") {
                                Task { await toggleRule(rule) }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)

                            if rule.status == "active" {
                                Button("立即运行") {
                                    Task { await runRule(rule) }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                            }
                        }
                        .disabled(busyId == rule.id)
                    }
                    .padding(.vertical, 4)
                }
            }
        }
    }

    private var pagesSection: some View {
        Section("Pages（已发布页面）") {
            if store.pages.isEmpty {
                Text("暂无已发布页面。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(store.pages) { page in
                    HStack(spacing: 10) {
                        Button {
                            selectedPage = page
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(page.title)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                if let folder = page.folder, !folder.isEmpty {
                                    Text(folder)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .buttonStyle(.plain)

                        Button {
                            Task { await share(page) }
                        } label: {
                            if busyId == page.id {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "square.and.arrow.up")
                                    .font(.subheadline)
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .accessibilityLabel("分享 \(page.title)")
                    }
                }
            }
        }
    }

    private func toggleRule(_ rule: AutomationRule) async {
        busyId = rule.id
        defer { busyId = nil }
        do {
            try await store.api.setAutomationEnabled(id: rule.id, enabled: rule.status != "active")
            await store.refreshWorkstation()
        } catch {
            store.bannerError = error.localizedDescription
        }
    }

    private func runRule(_ rule: AutomationRule) async {
        busyId = rule.id
        defer { busyId = nil }
        do {
            try await store.api.runAutomationNow(id: rule.id)
            store.showNotice("已触发规则立即运行。")
            await store.refreshWorkstation()
        } catch {
            store.bannerError = error.localizedDescription
        }
    }

    private func share(_ page: PublishedPage) async {
        guard let profile = store.profile else { return }
        busyId = page.id
        defer { busyId = nil }
        do {
            let res = try await store.api.sharePage(id: page.id, ttl: "7d")
            let full = res.url.hasPrefix("http") ? res.url : store.api.normalizeBaseURL(profile.baseURL) + res.url
            if let url = URL(string: full) {
                shareURLItem = ShareableURL(url: url)
            }
        } catch {
            store.bannerError = error.localizedDescription
        }
    }
}

private struct ShareableURL: Identifiable {
    let id = UUID()
    let url: URL
}

private struct ActivityShareSheet: UIViewControllerRepresentable {
    let items: [Any]
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }
    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
