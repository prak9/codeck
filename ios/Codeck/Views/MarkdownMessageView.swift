import SwiftUI
import UIKit

struct MarkdownMessageView: View {
    let text: String
    @Environment(\.colorScheme) private var scheme

    private var blocks: [MarkdownBlock] {
        MarkdownBlockParser.parse(text)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(blocks) { block in
                switch block.kind {
                case .heading(let level, let content):
                    headingView(level: level, content: content)
                case .paragraph(let content):
                    InlineMarkdownText(text: content)
                case .codeBlock(let language, let code):
                    CodeBlockCard(language: language, code: code)
                case .bullet(let indent, let content):
                    HStack(alignment: .top, spacing: 7) {
                        Text(indent == 0 ? "•" : (indent == 1 ? "◦" : "▪"))
                            .font(.callout.weight(.bold))
                            .foregroundStyle(indent == 0 ? CodeckTheme.accent : .secondary)
                            .frame(width: 12, alignment: .center)
                        InlineMarkdownText(text: content)
                    }
                    .padding(.leading, CGFloat(min(indent, 3)) * 14)
                case .numbered(let indent, let marker, let content):
                    HStack(alignment: .top, spacing: 6) {
                        Text(marker)
                            .font(.callout.weight(.semibold).monospacedDigit())
                            .foregroundStyle(CodeckTheme.accent)
                            .fixedSize()
                        InlineMarkdownText(text: content)
                    }
                    .padding(.leading, CGFloat(min(indent, 3)) * 14)
                case .blockquote(let content):
                    HStack(alignment: .top, spacing: 10) {
                        RoundedRectangle(cornerRadius: 2)
                            .fill(CodeckTheme.accent.opacity(0.65))
                            .frame(width: 3)
                        InlineMarkdownText(text: content)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 6)
                    .padding(.horizontal, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(CodeckTheme.elevated(scheme).opacity(0.65), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                case .table(let headers, let rows):
                    MarkdownTableView(headers: headers, rows: rows)
                case .divider:
                    Divider()
                        .padding(.vertical, 4)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func headingView(level: Int, content: String) -> some View {
        let font: Font = {
            switch level {
            case 1: return .title3.bold()
            case 2: return .headline.bold()
            case 3: return .subheadline.weight(.bold)
            default: return .callout.weight(.semibold)
            }
        }()
        InlineMarkdownText(text: content, font: font)
            .padding(.top, level <= 2 ? 6 : 3)
    }
}

private struct InlineMarkdownText: View {
    let text: String
    var font: Font = .system(size: 14.5)
    var lineSpacing: CGFloat = 4.5
    var expandWidth: Bool = true
    @Environment(\.colorScheme) private var scheme

    private var styledAttributed: AttributedString? {
        guard var attr = try? AttributedString(
            markdown: text,
            options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) else { return nil }
        let codeBg = scheme == .dark
            ? Color(red: 0.20, green: 0.20, blue: 0.22)
            : Color(uiColor: .secondarySystemFill)
        for run in attr.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                attr[run.range].font = .system(size: 13.0, design: .monospaced)
                attr[run.range].backgroundColor = codeBg
            }
        }
        return attr
    }

    var body: some View {
        Group {
            if let attributed = styledAttributed {
                Text(attributed)
            } else {
                Text(text)
            }
        }
        .font(font)
        .lineSpacing(lineSpacing)
        .multilineTextAlignment(.leading)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: expandWidth ? .infinity : nil, alignment: .leading)
    }
}

private struct CodeBlockCard: View {
    let language: String?
    let code: String
    @Environment(\.colorScheme) private var scheme
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text((language?.isEmpty == false ? language! : "code").lowercased())
                    .font(.caption2.weight(.semibold).monospaced())
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    UIPasteboard.general.string = code
                    copied = true
                    Task {
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        copied = false
                    }
                } label: {
                    Label(copied ? "已复制" : "复制", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(copied ? CodeckTheme.success : .secondary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(CodeckTheme.elevated(scheme))

            Divider()

            ScrollView(.horizontal, showsIndicators: true) {
                Text(code)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(.primary)
                    .textSelection(.enabled)
                    .padding(12)
            }
        }
        .background(CodeckTheme.card(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(CodeckTheme.border(scheme), lineWidth: 1)
        )
    }
}

private struct MarkdownTableView: View {
    let headers: [String]
    let rows: [[String]]
    @Environment(\.colorScheme) private var scheme

    private var columnCount: Int {
        max(headers.count, rows.map(\.count).max() ?? 0)
    }

    /// Precompute concrete fixed column widths so multi-line cells inside horizontal
    /// ScrollView always calculate exact wrapped row heights with zero vertical overlap.
    private var columnWidths: [CGFloat] {
        guard columnCount > 0 else { return [] }
        return (0..<columnCount).map { col in
            var maxUnits: Double = 0
            if col < headers.count {
                maxUnits = max(maxUnits, Self.visualUnits(headers[col]))
            }
            for row in rows where col < row.count {
                maxUnits = max(maxUnits, Self.visualUnits(row[col]))
            }
            let estimated = CGFloat(maxUnits * 7.6 + 26.0)
            let minW: CGFloat = col == 0 ? 104 : 96
            let maxW: CGFloat = col == 0 ? 168 : 236
            return min(maxW, max(minW, estimated))
        }
    }

    private var totalWidth: CGFloat {
        columnWidths.reduce(0, +)
    }

    private static func visualUnits(_ text: String) -> Double {
        var units: Double = 0
        for scalar in text.unicodeScalars {
            units += scalar.isASCII ? 1.0 : 1.85
        }
        return units
    }

    var body: some View {
        let widths = columnWidths
        let fullW = max(totalWidth, 240)
        ScrollView(.horizontal, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top, spacing: 0) {
                    ForEach(0..<columnCount, id: \.self) { col in
                        let cell = col < headers.count ? headers[col] : ""
                        InlineMarkdownText(text: cell, font: .caption.weight(.semibold), lineSpacing: 3, expandWidth: false)
                            .frame(width: widths[col] - 20, alignment: .leading)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 9)
                            .frame(width: widths[col], alignment: .topLeading)
                    }
                }
                .frame(width: fullW, alignment: .leading)
                .background(CodeckTheme.elevated(scheme))

                ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                    Divider()
                        .frame(width: fullW)
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(0..<columnCount, id: \.self) { col in
                            let cell = col < row.count ? row[col] : ""
                            InlineMarkdownText(text: cell, font: .caption.monospacedDigit(), lineSpacing: 3, expandWidth: false)
                                .frame(width: widths[col] - 20, alignment: .leading)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 9)
                                .frame(width: widths[col], alignment: .topLeading)
                        }
                    }
                    .frame(width: fullW, alignment: .leading)
                    .background(rowIdx % 2 == 1 ? CodeckTheme.elevated(scheme).opacity(0.32) : Color.clear)
                }
            }
            .frame(width: fullW, alignment: .leading)
        }
        .background(CodeckTheme.card(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(CodeckTheme.border(scheme), lineWidth: 1)
        )
    }
}

// MARK: - Block-level Markdown Parser

private struct MarkdownBlock: Identifiable {
    let id: Int
    let kind: Kind

    enum Kind {
        case heading(Int, String)
        case paragraph(String)
        case codeBlock(String?, String)
        case bullet(Int, String)
        case numbered(Int, String, String)
        case blockquote(String)
        case table([String], [[String]])
        case divider
    }
}

private enum MarkdownBlockParser {
    static func parse(_ input: String) -> [MarkdownBlock] {
        let normalized = input
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        var result: [MarkdownBlock] = []
        var idx = 0
        var nextId = 0

        func emit(_ kind: MarkdownBlock.Kind) {
            result.append(MarkdownBlock(id: nextId, kind: kind))
            nextId += 1
        }

        while idx < lines.count {
            let line = lines[idx]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                idx += 1
                continue
            }

            // Fenced code block ``` or ~~~
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                let fenceChar = trimmed.first!
                let fencePrefix = String(repeating: fenceChar, count: 3)
                let lang = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                idx += 1
                var codeLines: [String] = []
                while idx < lines.count {
                    let candidate = lines[idx].trimmingCharacters(in: .whitespaces)
                    if candidate.hasPrefix(fencePrefix) {
                        idx += 1
                        break
                    }
                    codeLines.append(lines[idx])
                    idx += 1
                }
                emit(.codeBlock(lang.isEmpty ? nil : lang, codeLines.joined(separator: "\n")))
                continue
            }

            // Horizontal rule --- / *** / ___
            if isHorizontalRule(trimmed) {
                emit(.divider)
                idx += 1
                continue
            }

            // ATX Heading # .. ######
            if let (level, title) = parseHeading(trimmed) {
                emit(.heading(level, title))
                idx += 1
                continue
            }

            // Markdown Table: header line with | followed by separator line | --- | --- |
            if idx + 1 < lines.count,
               line.contains("|"),
               isTableSeparator(lines[idx + 1]) {
                let headers = splitTableRow(line)
                idx += 2
                var rows: [[String]] = []
                while idx < lines.count {
                    let rowLine = lines[idx]
                    let rowTrimmed = rowLine.trimmingCharacters(in: .whitespaces)
                    if rowTrimmed.isEmpty || !rowLine.contains("|") { break }
                    rows.append(splitTableRow(rowLine))
                    idx += 1
                }
                emit(.table(headers, rows))
                continue
            }

            // Blockquote > ...
            if trimmed.hasPrefix(">") {
                var quoteLines: [String] = []
                while idx < lines.count {
                    let t = lines[idx].trimmingCharacters(in: .whitespaces)
                    guard t.hasPrefix(">") else { break }
                    var body = String(t.dropFirst())
                    if body.hasPrefix(" ") { body.removeFirst() }
                    quoteLines.append(body)
                    idx += 1
                }
                emit(.blockquote(quoteLines.joined(separator: "\n")))
                continue
            }

            // Unordered list item (- / * / +)
            if let (indent, content) = parseBullet(line) {
                emit(.bullet(indent, content))
                idx += 1
                continue
            }

            // Ordered list item (1. / 2) ...)
            if let (indent, marker, content) = parseNumbered(line) {
                emit(.numbered(indent, marker, content))
                idx += 1
                continue
            }

            // Paragraph: collect contiguous normal text lines
            var paraLines: [String] = [line]
            idx += 1
            while idx < lines.count {
                let nextLine = lines[idx]
                let nextTrim = nextLine.trimmingCharacters(in: .whitespaces)
                if nextTrim.isEmpty
                    || nextTrim.hasPrefix("```")
                    || nextTrim.hasPrefix("~~~")
                    || nextTrim.hasPrefix(">")
                    || isHorizontalRule(nextTrim)
                    || parseHeading(nextTrim) != nil
                    || parseBullet(nextLine) != nil
                    || parseNumbered(nextLine) != nil
                    || (idx + 1 < lines.count && nextLine.contains("|") && isTableSeparator(lines[idx + 1])) {
                    break
                }
                paraLines.append(nextLine)
                idx += 1
            }
            emit(.paragraph(paraLines.joined(separator: "\n")))
        }

        return result
    }

    private static func isHorizontalRule(_ trimmed: String) -> Bool {
        let stripped = trimmed.replacingOccurrences(of: " ", with: "")
        guard stripped.count >= 3 else { return false }
        let chars = Set(stripped)
        return chars.count == 1 && (chars.contains("-") || chars.contains("*") || chars.contains("_"))
    }

    private static func parseHeading(_ trimmed: String) -> (Int, String)? {
        var hashes = 0
        for ch in trimmed {
            if ch == "#" { hashes += 1 } else { break }
        }
        guard (1...6).contains(hashes) else { return nil }
        let rest = trimmed.dropFirst(hashes)
        guard rest.first == " " else { return nil }
        let title = rest.trimmingCharacters(in: .whitespaces)
        return title.isEmpty ? nil : (hashes, title)
    }

    private static func leadingIndentLevel(_ line: String) -> (spaces: Int, rest: Substring) {
        var spaces = 0
        var idx = line.startIndex
        while idx < line.endIndex {
            let ch = line[idx]
            if ch == " " { spaces += 1 }
            else if ch == "\t" { spaces += 2 }
            else { break }
            idx = line.index(after: idx)
        }
        return (spaces, line[idx...])
    }

    private static func parseBullet(_ line: String) -> (Int, String)? {
        let (spaces, rest) = leadingIndentLevel(line)
        guard let first = rest.first, (first == "-" || first == "*" || first == "+") else { return nil }
        let afterMarker = rest.dropFirst()
        guard afterMarker.first == " " else { return nil }
        let content = afterMarker.dropFirst().trimmingCharacters(in: .whitespaces)
        guard !content.isEmpty else { return nil }
        return (spaces / 2, content)
    }

    private static func parseNumbered(_ line: String) -> (Int, String, String)? {
        let (spaces, rest) = leadingIndentLevel(line)
        var digits = ""
        var idx = rest.startIndex
        while idx < rest.endIndex, rest[idx].isNumber {
            digits.append(rest[idx])
            idx = rest.index(after: idx)
        }
        guard !digits.isEmpty, idx < rest.endIndex else { return nil }
        let punct = rest[idx]
        guard punct == "." || punct == ")" else { return nil }
        let nextIdx = rest.index(after: idx)
        guard nextIdx < rest.endIndex, rest[nextIdx] == " " else { return nil }
        let content = rest[rest.index(after: nextIdx)...].trimmingCharacters(in: .whitespaces)
        guard !content.isEmpty else { return nil }
        return (spaces / 2, "\(digits).", content)
    }

    private static func isTableSeparator(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.contains("|") && trimmed.contains("-") else { return false }
        let cells = splitTableRow(trimmed)
        guard !cells.isEmpty else { return false }
        return cells.allSatisfy { cell in
            let s = cell.trimmingCharacters(in: .whitespaces)
            guard !s.isEmpty else { return false }
            return s.allSatisfy { $0 == "-" || $0 == ":" } && s.contains("-")
        }
    }

    private static func splitTableRow(_ line: String) -> [String] {
        var s = line.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("|") { s.removeFirst() }
        if s.hasSuffix("|") { s.removeLast() }
        return s.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
    }
}
