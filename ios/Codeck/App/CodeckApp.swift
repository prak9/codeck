import SwiftUI

@main
struct CodeckApp: App {
    @StateObject private var store = CodeckStore()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            ZStack(alignment: .top) {
                Group {
                    if store.profile == nil {
                        OnboardingView()
                    } else if store.isLocked {
                        BiometricLockView()
                    } else {
                        RootTabView()
                    }
                }
                .environmentObject(store)

                if let error = store.bannerError {
                    ToastBanner(text: error, isError: true) {
                        store.bannerError = nil
                    }
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .zIndex(10)
                } else if let notice = store.bannerNotice {
                    ToastBanner(text: notice, isError: false) {
                        store.bannerNotice = nil
                    }
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .zIndex(10)
                }
            }
            .animation(.spring(response: 0.3, dampingFraction: 0.85), value: store.bannerError)
            .animation(.spring(response: 0.3, dampingFraction: 0.85), value: store.bannerNotice)
            .preferredColorScheme(store.colorSchemeOverride)
            .tint(CodeckTheme.accent)
            .onChange(of: scenePhase) { _, newPhase in
                store.handleScenePhase(newPhase)
            }
        }
    }
}

private struct BiometricLockView: View {
    @EnvironmentObject private var store: CodeckStore
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        ZStack {
            CodeckTheme.surface(scheme).ignoresSafeArea()
            VStack(spacing: 20) {
                BrandMarkView(size: 64)
                Text("Codeck 已锁定")
                    .font(.title2.bold())
                Text("验证面容 ID 或设备密码以访问你的服务器会话。")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 32)
                Button {
                    Task { await store.unlockWithBiometrics() }
                } label: {
                    Label("解锁 Codeck", systemImage: "faceid")
                        .font(.headline)
                        .frame(maxWidth: 240)
                        .padding(.vertical, 12)
                }
                .buttonStyle(.borderedProminent)
                .padding(.top, 8)
            }
        }
        .task {
            await store.unlockWithBiometrics()
        }
    }
}

private struct ToastBanner: View {
    let text: String
    let isError: Bool
    let dismiss: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundStyle(isError ? CodeckTheme.danger : CodeckTheme.success)
            Text(text)
                .font(.footnote.weight(.medium))
                .lineLimit(3)
            Spacer(minLength: 0)
            Button(action: dismiss) {
                Image(systemName: "xmark")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke((isError ? CodeckTheme.danger : CodeckTheme.success).opacity(0.35), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.18), radius: 14, y: 6)
        .padding(.horizontal, 16)
        .padding(.top, 8)
    }
}
