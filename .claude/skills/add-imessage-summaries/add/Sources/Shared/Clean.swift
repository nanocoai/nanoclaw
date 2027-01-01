// Text cleaning shared by both binaries. Removes characters that can hide or disguise text.
import Foundation

/// Strips control, format (bidi, zero-width, Unicode tag), private-use and unassigned characters,
/// variation selectors and replacement/object characters, and keeps at most 4 combining marks on one
/// character. `flatten` turns line breaks into " / " so one message is always one line. `maxChars` cuts
/// the result and reports it; with it, at most 8 times that many scalars of the input are looked at, so a
/// huge input costs no more than a long one. One pass, so the cost grows with the length, not its square.
func cleanText(_ s: String, maxChars: Int? = nil, flatten: Bool = false) -> (text: String, truncated: Bool) {
    var src = String.UnicodeScalarView()
    var cutInput = false
    let budget = maxChars.map { $0 * 8 } ?? Int.max
    var taken = 0
    for u in s.unicodeScalars {
        if taken == budget { cutInput = true; break }
        src.append(u)
        taken += 1
    }
    var out = String.UnicodeScalarView()
    var newlines = 0
    var marks = 0
    var pendingBreak = false
    for u in String(src).precomposedStringWithCanonicalMapping.unicodeScalars {
        let v = u.value
        if (0xFE00...0xFE0F).contains(v) || (0xE0100...0xE01EF).contains(v) || v == 0xFFFC || v == 0xFFFD { continue }
        var c = u
        let cat = u.properties.generalCategory
        switch cat {
        case .control:
            if u == "\n" { c = "\n" } else if u == "\t" { c = " " } else { continue }
        case .lineSeparator, .paragraphSeparator:
            c = "\n"
        case .format, .privateUse, .surrogate, .unassigned:
            continue
        default:
            break
        }
        // A few characters must not be able to carry a megabyte of marks.
        if cat == .nonspacingMark || cat == .enclosingMark || cat == .spacingMark {
            marks += 1
            if marks > 4 { continue }
        } else {
            marks = 0
        }
        if c == "\n" {
            if flatten {
                while out.last == " " { out.removeLast() }
                pendingBreak = true
                continue
            }
            newlines += 1
            if newlines <= 2 { out.append(c) }
            continue
        }
        if pendingBreak {
            if c == " " { continue }
            if !out.isEmpty { out.append(contentsOf: " / ".unicodeScalars) }
            pendingBreak = false
        }
        if c != " " { newlines = 0 }
        out.append(c)
    }
    var text = String(out).trimmingCharacters(in: .whitespacesAndNewlines)
    var truncated = cutInput
    if let m = maxChars, text.count > m {
        // Trimmed again after the cut, so cleaning an already clean string changes nothing: the config
        // tool and the reader clean a chat's name separately and must get the same result.
        text = String(text.prefix(m)).trimmingCharacters(in: .whitespacesAndNewlines)
        if flatten { while text.hasSuffix(" /") { text = String(text.dropLast(2)).trimmingCharacters(in: .whitespaces) } }
        truncated = true
    }
    return (text, truncated)
}

/// Cuts at a word boundary at or before `max` characters.
func capWords(_ s: String, _ max: Int) -> String {
    guard s.count > max else { return s }
    let cut = String(s.prefix(max - 3))
    if let sp = cut.lastIndex(of: " "), cut.distance(from: cut.startIndex, to: sp) > max / 2 {
        return String(cut[..<sp]) + "..."
    }
    return cut + "..."
}
