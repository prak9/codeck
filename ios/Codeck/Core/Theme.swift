import SwiftUI

enum CodeckTheme {
    static let accent = Color(red: 1.0, green: 0.420, blue: 0.208) // #FF6B35
    static let success = Color(red: 0.396, green: 0.831, blue: 0.431) // #65D46E
    static let warning = Color(red: 0.918, green: 0.702, blue: 0.031) // #EAB308
    static let danger = Color(red: 1.0, green: 0.412, blue: 0.380) // #FF6961
    static let info = Color(red: 0.220, green: 0.741, blue: 0.973) // #38BDF8

    static func surface(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.082, green: 0.082, blue: 0.090) : Color(uiColor: .systemGroupedBackground)
    }

    static func card(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.125, green: 0.125, blue: 0.141) : Color(uiColor: .secondarySystemGroupedBackground)
    }

    static func elevated(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.165, green: 0.165, blue: 0.184) : Color(uiColor: .tertiarySystemGroupedBackground)
    }

    static func border(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.09) : Color.black.opacity(0.08)
    }

    static func providerGlyph(_ kind: String?) -> String {
        switch kind?.lowercased() {
        case "agy": return "G›"
        case "codex": return "C›"
        case "claude": return "A›"
        case "qodercli": return "Q›"
        default: return "$_"
        }
    }

    static func providerName(_ kind: String?) -> String {
        switch kind?.lowercased() {
        case "agy": return "Antigravity"
        case "codex": return "Codex"
        case "claude": return "Claude"
        case "qodercli": return "Qoder"
        default: return "Shell"
        }
    }

    static func statusColor(executionState: String, needsAttention: Bool = false) -> Color {
        if needsAttention { return danger }
        switch executionState {
        case "working", "background": return warning
        case "needs_attention": return danger
        default: return success
        }
    }

    static func relativeTime(fromMs ms: Double?) -> String {
        guard let ms, ms > 0 else { return "" }
        let date = Date(timeIntervalSince1970: ms / 1000.0)
        return relativeTime(from: date)
    }

    static func relativeTime(from date: Date) -> String {
        let delta = Date().timeIntervalSince(date)
        if abs(delta) < 60 { return "刚刚" }
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.unitsStyle = .short
        return formatter.localizedString(for: date, relativeTo: Date())
    }
}

struct PillBadge: View {
    let text: String
    var color: Color = .secondary

    var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(color.opacity(0.14), in: Capsule())
            .overlay(Capsule().stroke(color.opacity(0.28), lineWidth: 0.5))
            .lineLimit(1)
    }
}

struct BrandMarkView: View {
    var size: CGFloat = 44

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.25, style: .continuous)
                .fill(CodeckTheme.accent.gradient)
                .shadow(color: CodeckTheme.accent.opacity(0.32), radius: 10, y: 4)
            Text("C/")
                .font(.system(size: size * 0.42, weight: .heavy, design: .monospaced))
                .tracking(-1)
                .foregroundStyle(.white)
        }
        .frame(width: size, height: size)
    }
}

struct CardStyle: ViewModifier {
    @Environment(\.colorScheme) private var scheme

    func body(content: Content) -> some View {
        content
            .padding(14)
            .background(CodeckTheme.card(scheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .stroke(CodeckTheme.border(scheme), lineWidth: 1)
            )
    }
}

extension View {
    func codeckCard() -> some View {
        modifier(CardStyle())
    }
}
