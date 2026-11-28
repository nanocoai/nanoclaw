// Shared by imsg-reader and imsg-reader-config: fixed paths, the config format and its validation.
import Foundation

enum Consts {
    static let version = "0.2.1"
    static let configDir = "/Library/Application Support/imsg-reader"
    static let configPath = configDir + "/config.json"
    static let readerPath = "/usr/local/libexec/imsg-reader"
    static let label = "com.nanoclaw.imsg-reader"
    static let plistPath = "/Library/LaunchAgents/com.nanoclaw.imsg-reader.plist"
    static let stateRel = "Library/Application Support/imsg-reader"
    #if TESTING
    static let subsystem = "com.nanoclaw.imsg-reader.test"
    #else
    static let subsystem = "com.nanoclaw.imsg-reader"
    #endif
}

struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ d: String) { description = d }
}

/// What add-thread showed for one chat when the owner picked it. The chat list sits in a folder any
/// program running as the owner could rewrite, so the reader checks each chat against chat.db on every run.
struct ChatExpect: Codable, Equatable {
    /// The chat's name ("" for an unnamed chat). It must match exactly.
    var name: String
    /// Member handles shown. For a named chat, its members now and these must overlap by at least 75%
    /// (shared members over all members of either); an unnamed chat's members must match exactly.
    var members: [String]
}

struct ThreadConfig: Codable, Equatable {
    var guids: [String]
    var senders: [String: String]?
    var hold_minutes: Int?
    var backfill_days: Int?
    /// One entry per guid, written by add-thread.
    var expect_chats: [String: ChatExpect]?
    /// Version 0.1 kept one name and one member list for the whole thread. Still read for a
    /// single-chat thread, where it means the same thing; a thread with more chats must be re-added.
    var expect_name: String?
    var expect_members: [String]?
    /// When add-thread saved the thread (ISO 8601). Nothing sent more than backfill_days before this is
    /// ever released, whatever the user-writable state file says. install.sh's init sets it for older threads.
    var added_at: String?
    var hold: Int { hold_minutes ?? 15 }
    var addedAt: Date? { added_at.flatMap(isoDate) }
    var backfill: Int { backfill_days ?? 2 }

    /// The expectation for each guid, or nil if one is missing.
    func expectations() -> [String: ChatExpect]? {
        if let e = expect_chats { return guids.allSatisfy { e[$0] != nil } ? e : nil }
        if guids.count == 1, expect_name != nil || expect_members != nil {
            return [guids[0]: ChatExpect(name: expect_name ?? "", members: expect_members ?? [])]
        }
        return nil
    }
}

struct AgentConfig: Codable, Equatable {
    var threads: [String]
}

struct ReaderConfig: Codable, Equatable {
    var version: Int?
    /// The macOS account whose Messages this reader serves. Other accounts' runs exit quietly.
    var user: String?
    var threads: [String: ThreadConfig]
    var agents: [String: AgentConfig]
    var setup: Bool?
    /// When setup was turned on (ISO 8601). The chat list is written for an hour, then setup counts as off.
    var setup_since: String?
    var retain_days: Int?
    var retain: Int { retain_days ?? 30 }

    static let setupHours = 1.0

    /// Setup is on, and was turned on less than an hour ago.
    func setupActive(now: Date) -> Bool {
        guard setup == true, let since = setup_since.flatMap(isoDate) else { return false }
        let age = now.timeIntervalSince(since)
        return age >= -300 && age < ReaderConfig.setupHours * 3600
    }
}

/// Parses the ISO 8601 times the config and health files use, like 2026-11-23T14:40:43-05:00.
func isoDate(_ s: String) -> Date? {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f.date(from: s)
}

func isoString(_ d: Date) -> String {
    let f = ISO8601DateFormatter()
    f.timeZone = TimeZone.current
    f.formatOptions = [.withInternetDateTime]
    return f.string(from: d)
}

private func isLowerAlnum(_ c: Unicode.Scalar) -> Bool { ("a"..."z").contains(c) || ("0"..."9").contains(c) }
private func isAlnum(_ c: Unicode.Scalar) -> Bool { isLowerAlnum(c) || ("A"..."Z").contains(c) }

/// Thread names end up in batch file names, so they are restricted to [a-z0-9-], up to 40.
func isValidName(_ s: String) -> Bool {
    let u = Array(s.unicodeScalars)
    guard let f = u.first, u.count <= 40 else { return false }
    return isLowerAlnum(f) && u.allSatisfy { isLowerAlnum($0) || $0 == "-" }
}

let threadNameRule = "lowercase letters, digits and dashes, starting with a letter or digit, up to 40"

/// Agent names are outbox folder names. They follow NanoClaw's group folder rule, so an agent can be
/// named exactly like its group folder: up to 63 of [A-Za-z0-9_-], a letter or digit at both ends.
func isValidAgentName(_ s: String) -> Bool {
    let u = Array(s.unicodeScalars)
    guard let f = u.first, let l = u.last, u.count <= 63 else { return false }
    return isAlnum(f) && isAlnum(l) && u.allSatisfy { isAlnum($0) || $0 == "-" || $0 == "_" }
}

let agentNameRule = "letters, digits, _ and -, a letter or digit at both ends, up to 63 (a NanoClaw group folder name works as is)"

/// Names that would let a sender pass as the owner or as the reader's own labels.
func isReservedSenderName(_ n: String) -> Bool {
    let l = n.lowercased()
    return l == "you" || l == "me" || l.hasPrefix("unknown")
}

/// Nil if `n` can be a member's display name, else why not.
func senderNameProblem(_ n: String) -> String? {
    if n.isEmpty || n.count > 40 { return "1 to 40 characters" }
    if cleanText(n, flatten: true).text != n { return "plain characters only" }
    if isReservedSenderName(n) { return "You, Me and names starting with Unknown are reserved" }
    return nil
}

private func clean(_ s: String, _ max: Int) -> Bool { !s.isEmpty && s.count <= max && cleanText(s, flatten: true).text == s }

func validateConfig(_ c: ReaderConfig) throws {
    if let u = c.user, u.isEmpty || u.count > 64 || cleanText(u).text != u {
        throw Failure("config: bad user")
    }
    for (alias, t) in c.threads {
        guard isValidName(alias) else { throw Failure("thread name '\(alias)' must be \(threadNameRule)") }
        guard (1...4).contains(t.guids.count) else { throw Failure("thread \(alias): needs 1 to 4 guids") }
        for g in t.guids where !clean(g, 200) { throw Failure("thread \(alias): bad guid") }
        guard Set(t.guids).count == t.guids.count else { throw Failure("thread \(alias): a guid is listed twice") }
        guard (0...1440).contains(t.hold) else { throw Failure("thread \(alias): hold_minutes must be 0 to 1440") }
        guard (0...14).contains(t.backfill) else { throw Failure("thread \(alias): backfill_days must be 0 to 14") }
        if let a = t.added_at, isoDate(a) == nil { throw Failure("thread \(alias): added_at isn't a time") }
        if let n = t.expect_name, n.count > 60 || cleanText(n, flatten: true).text != n { throw Failure("thread \(alias): bad expect_name") }
        for h in t.expect_members ?? [] where !clean(h, 200) { throw Failure("thread \(alias): bad expect_members entry") }
        for (g, e) in t.expect_chats ?? [:] {
            guard t.guids.contains(g) else { throw Failure("thread \(alias): expect_chats names a chat that isn't in guids") }
            guard e.name.count <= 60, cleanText(e.name, flatten: true).text == e.name else { throw Failure("thread \(alias): bad expected chat name") }
            for h in e.members where !clean(h, 200) { throw Failure("thread \(alias): bad expected member") }
        }
        for (h, n) in t.senders ?? [:] {
            guard clean(h, 200) else { throw Failure("thread \(alias): bad sender handle") }
            if let why = senderNameProblem(n) { throw Failure("thread \(alias): sender name '\(n)' isn't allowed (\(why))") }
        }
    }
    var seen: Set<String> = []
    for (agent, a) in c.agents {
        guard isValidAgentName(agent) else { throw Failure("agent name '\(agent)' must be \(agentNameRule)") }
        // Outbox folders sit on a case-insensitive disk, so "Main" and "main" would share one.
        guard seen.insert(agent.lowercased()).inserted else { throw Failure("agent names '\(agent)' and another differ only in case") }
        for t in a.threads where c.threads[t] == nil {
            throw Failure("agent \(agent) lists thread \(t), which isn't configured")
        }
    }
    guard (1...365).contains(c.retain) else { throw Failure("retain_days must be 1 to 365") }
    if let s = c.setup_since, isoDate(s) == nil { throw Failure("setup_since isn't a time") }
}

func decodeConfig(_ d: Data) throws -> ReaderConfig {
    let c: ReaderConfig
    do { c = try JSONDecoder().decode(ReaderConfig.self, from: d) }
    catch { throw Failure("config.json doesn't parse: \(error.localizedDescription)") }
    try validateConfig(c)
    return c
}

func encodeConfig(_ c: ReaderConfig) throws -> Data {
    let e = JSONEncoder()
    e.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    return try e.encode(c) + Data("\n".utf8)
}
