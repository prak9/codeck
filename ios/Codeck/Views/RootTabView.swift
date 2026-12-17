import SwiftUI

struct RootTabView: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        TabView(selection: $store.selectedTab) {
            SessionsView()
                .tabItem {
                    Label("会话", systemImage: "bubble.left.and.bubble.right.fill")
                }
                .tag(RootTab.sessions)

            InboxView()
                .tabItem {
                    Label("Inbox", systemImage: "tray.full.fill")
                }
                .badge(store.inbox?.counts.todos ?? 0)
                .tag(RootTab.inbox)

            WorkstationView()
                .tabItem {
                    Label("工作台", systemImage: "square.grid.2x2.fill")
                }
                .tag(RootTab.workstation)

            SettingsView()
                .tabItem {
                    Label("设置", systemImage: "gearshape.fill")
                }
                .badge(store.hasAvailableUpdate ? "新" : nil)
                .tag(RootTab.settings)
        }
        .tint(CodeckTheme.accentColor(scheme))
    }
}
