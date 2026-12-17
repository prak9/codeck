import SwiftUI

enum CodeckTheme {
    // MARK: - Brand & Semantic Colors (exact parity with public/remote.css)

    static let accentDark = Color(red: 1.0, green: 0.420, blue: 0.208)      // #FF6B35
    static let accentLight = Color(red: 0.761, green: 0.255, blue: 0.047)   // #C2410C
    static let accent = accentDark

    static func accentColor(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? accentDark : accentLight
    }

    static func accentText(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 1.0, green: 0.604, blue: 0.467) : Color(red: 0.659, green: 0.227, blue: 0.063) // #FF9A77 / #A83A10
    }

    static func accentSoft(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? accentDark.opacity(0.11) : accentLight.opacity(0.06)
    }

    static let success = Color(red: 0.443, green: 0.843, blue: 0.486)       // #71D77C
    static let warning = Color(red: 1.0, green: 0.820, blue: 0.357)         // #FFD15B
    static let danger = Color(red: 1.0, green: 0.412, blue: 0.380)          // #FF6961
    static let info = Color(red: 0.475, green: 0.788, blue: 1.0)            // #79C9FF

    static func successColor(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.396, green: 0.831, blue: 0.431) : Color(red: 0.141, green: 0.510, blue: 0.235) // #65D46E / #24823C
    }

    static func warningColor(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 1.0, green: 0.831, blue: 0.353) : Color(red: 0.651, green: 0.427, blue: 0.0) // #FFD45A / #A66D00
    }

    static func dangerColor(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 1.0, green: 0.412, blue: 0.380) : Color(red: 0.706, green: 0.137, blue: 0.094) // #FF6961 / #B42318
    }

    static func reasoningColor(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.741, green: 0.612, blue: 1.0) : Color(red: 0.427, green: 0.157, blue: 0.851) // #BD9CFF / #6D28D9
    }

    static func fileColor(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.475, green: 0.788, blue: 1.0) : Color(red: 0.012, green: 0.412, blue: 0.631) // #79C9FF / #0369A1
    }

    // MARK: - Surfaces (Dark: #151517 base, #1B1B1E drawer, #2E3436 conversation; Light: #FFFFFF base/chat, #F7F7F8 panel)

    static func surface(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.082, green: 0.082, blue: 0.090) : Color.white // #151517 / #FFFFFF
    }

    static func drawerSurface(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.106, green: 0.106, blue: 0.118) : Color(red: 0.969, green: 0.969, blue: 0.969) // #1B1B1E / #F7F7F7
    }

    static func conversationSurface(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.180, green: 0.204, blue: 0.212) : Color.white // #2E3436 / #FFFFFF
    }

    static func card(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.125, green: 0.125, blue: 0.141) : Color(red: 0.969, green: 0.969, blue: 0.973) // #202024 / #F7F7F8
    }

    static func elevated(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.05) : Color(red: 0.929, green: 0.929, blue: 0.929) // #FFFFFF0C / #EDEDED
    }

    static func composerSurface(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.149, green: 0.149, blue: 0.161) : Color.white // #262629 / #FFFFFF
    }

    static func codeSurface(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.055, green: 0.055, blue: 0.063) : Color(red: 0.969, green: 0.969, blue: 0.973) // #0E0E10 / #F7F7F8
    }

    static func border(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.08) : Color.black.opacity(0.07) // #FFFFFF14 / #00000012
    }

    static func borderStrong(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.14) : Color.black.opacity(0.125) // #FFFFFF24 / #00000020
    }

    // MARK: - Text Inks

    static func ink(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.961, green: 0.961, blue: 0.969) : Color(red: 0.067, green: 0.067, blue: 0.067) // #F5F5F7 / #111111
    }

    static func assistantInk(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.922, green: 0.910, blue: 0.898) : Color(red: 0.067, green: 0.067, blue: 0.067) // #EBE8E5 / #111111
    }

    static func muted(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.608, green: 0.608, blue: 0.631) : Color(red: 0.337, green: 0.337, blue: 0.337) // #9B9BA1 / #565656
    }

    static func subtle(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.443, green: 0.443, blue: 0.463) : Color(red: 0.522, green: 0.522, blue: 0.522) // #717176 / #858585
    }

    // MARK: - Typography (Courier New for terminal/user/glyphs, clean sans for UI & formatted Markdown)

    static func courier(_ size: CGFloat, bold: Bool = false) -> Font {
        .custom(bold ? "CourierNewPS-BoldMT" : "CourierNewPSMT", size: size)
    }

    static func ui(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight, design: .default)
    }

    // MARK: - Provider & Status Helpers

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

    static func statusColor(executionState: String, needsAttention: Bool = false, scheme: ColorScheme = .dark) -> Color {
        if needsAttention { return dangerColor(scheme) }
        switch executionState {
        case "working", "background": return warningColor(scheme)
        case "needs_attention": return dangerColor(scheme)
        default: return successColor(scheme)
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

struct PresenceDot: View {
    let color: Color
    var size: CGFloat = 7

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: size, height: size)
            .overlay(
                Circle()
                    .stroke(color.opacity(0.22), lineWidth: 3)
            )
    }
}

struct PillBadge: View {
    let text: String
    var color: Color = .secondary

    var body: some View {
        Text(text)
            .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(color.opacity(0.11), in: Capsule())
            .overlay(Capsule().stroke(color.opacity(0.22), lineWidth: 0.7))
            .lineLimit(1)
    }
}

struct BrandMarkView: View {
    var size: CGFloat = 44

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
                .fill(CodeckTheme.accentDark)
                .shadow(color: CodeckTheme.accentDark.opacity(0.24), radius: 10, y: 4)
            Text("C/")
                .font(CodeckTheme.courier(size * 0.42, bold: true))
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
            .background(CodeckTheme.card(scheme), in: RoundedRectangle(cornerRadius: scheme == .dark ? 12 : 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: scheme == .dark ? 12 : 16, style: .continuous)
                    .stroke(CodeckTheme.border(scheme), lineWidth: 1)
            )
    }
}

extension View {
    func codeckCard() -> some View {
        modifier(CardStyle())
    }
}
