// One run: sandbox, check, read allowlisted threads, summarize on device, write per-agent outboxes.
import Foundation
import os

struct Options {
    var configPath = Consts.configPath
    var dbPath: String
    var home: String
    var stateDir: String
    var now: Date? = nil
    var summarizer = "apple"
    var ownerCheck = true
    var sandbox = true
}

struct Msg {
    let rowid: Int64
    let text: String?
    let body: [UInt8]?
    let handle: String?
    let date: Int64
    let fromMe: Bool
    let itemType: Int64
    let groupAction: Int64
    let otherHandle: String?
    let assocType: Int64
    let hasAttach: Bool
    let edited: Int64
    let retracted: Int64
    let balloon: String?
    let groupTitle: String?
    let service: String?
}

/// What a record is about: the message as it stands, an edit seen after it was released, or its
/// attachments disappearing while its text stayed. Each gets its own id.
enum Change {
    case none, edit, attachmentsRemoved, textRemoved
}

struct Pending {
    let id: Int
    let msg: Msg
    let text: String
    let truncated: Bool
    let attach: String
    /// The rowid this record replaces: set for later changes, and for a message that was already
    /// edited when it was first released (an earlier copy of it may be out after a state reset).
    let corrects: Int64?
    let change: Change
}

struct Validated {
    let summary: String
    let kind: String
    let needsAction: Bool
    let deadline: String?
    let facts: [String]
}

enum Outcome {
    case ok(Validated)
    case failed(String)
    /// The model failed this time; the message waits for the next run.
    case retry
}

let log = Logger(subsystem: Consts.subsystem, category: "audit")

func runReader(_ o: Options) async -> Int32 {
    umask(0o077)
    let now = o.now ?? Date()
    var health = Health(run_started: iso(Date()))
    do {
        try ensureDir(o.stateDir)
    } catch {
        log.error("can't create state folder: \(String(describing: error), privacy: .public)")
        return 1
    }
    if o.sandbox {
        do {
            try applySandbox(home: o.home, state: o.stateDir, config: o.configPath)
        } catch {
            health.error = "\(error)"
            try? writeHealth(health, o.stateDir)
            log.error("\(String(describing: error), privacy: .public)")
            return 1
        }
    }
    health.sandboxed = sandboxIsActive(home: o.home)
    // Only "another run holds it" means stand down. A lock that can't be taken for another reason is an
    // error, reported after the outboxes are cleaned: no other run can hold it either, so cleaning is safe.
    var lockFD: Int32? = nil
    var lockProblem: String? = nil
    switch acquireLock(o.stateDir) {
    case .held(let fd):
        lockFD = fd
    case .busy:
        log.notice("another run is active; exiting")
        return 0
    case .failed(let why):
        lockProblem = why
    }
    defer { if let fd = lockFD { close(fd) } }
    // These switch off the unified log, which would hide the reader's audit lines, and launchctl setenv
    // can hand them to the job without sudo.
    let quieting = ProcessInfo.processInfo.environment.keys.filter { $0.hasPrefix("OS_ACTIVITY_") }.sorted()
    health.last_ok = loadHealth(o.stateDir)?.last_ok
    log.notice("run start v\(Consts.version, privacy: .public) sandboxed=\(health.sandboxed, privacy: .public)")

    do {
        if o.sandbox && !health.sandboxed { throw Failure("the sandbox didn't take effect; refusing to read anything") }
        if o.ownerCheck {
            try checkRootOwned(o.configPath)
            try checkRootOwnedChain((o.configPath as NSString).deletingLastPathComponent)
            guard let exe = ownExecutablePath() else { throw Failure("can't find own executable path") }
            try checkRootOwned(exe)
            try checkRootOwnedChain((exe as NSString).deletingLastPathComponent)
        }
        let readConfig: () throws -> ReaderConfig = {
            guard let d = FileManager.default.contents(atPath: o.configPath) else {
                throw Failure("config missing or unreadable: \(o.configPath)")
            }
            return try decodeConfig(d)
        }
        // The job loads in every account's session, but only root and the account the reader serves can
        // read the config. Its access list says who that is, so other accounts stand down quietly.
        if FileManager.default.contents(atPath: o.configPath) == nil {
            let readers = readersAllowedByACL(o.configPath)
            if !readers.isEmpty && !readers.contains(userName()) {
                log.notice("config is for another account; exiting")
                return 0
            }
        }
        let cfg = try readConfig()
        if let u = cfg.user, u != userName() {
            log.notice("config is for another account; exiting")
            return 0
        }
        let setupOn = cfg.setupActive(now: now)
        health.setup = setupOn
        // Revocations first, before chat.db is opened, so they happen even if the rest of the run can't.
        try cleanOutbox(cfg, stateDir: o.stateDir, now: now)
        if !setupOn { try removeSetupListing(o.stateDir) }
        if let why = lockProblem { throw Failure(why) }
        if !quieting.isEmpty {
            throw Failure("the reader's environment sets \(quieting.joined(separator: ", ")), which would hide its log, so it read nothing. Clear it with: launchctl unsetenv \(quieting[0])")
        }

        let db = try ChatDB(path: o.dbPath)
        let cols = try db.columns("message")
        let required = ["ROWID", "guid", "text", "attributedBody", "handle_id", "date", "is_from_me"]
        let missing = required.filter { !cols.contains($0) }
        guard missing.isEmpty else { throw Failure("chat.db layout changed: message table lacks \(missing.joined(separator: ", ")). Reader needs an update") }
        for t in ["chat", "chat_message_join", "handle"] where try !db.tableExists(t) {
            throw Failure("chat.db layout changed: no \(t) table. Reader needs an update")
        }
        let optional = ["date_edited", "date_retracted", "item_type", "group_action_type", "other_handle",
                        "associated_message_type", "cache_has_attachments", "balloon_bundle_id", "group_title"]
        health.schema_missing_optional = optional.filter { !cols.contains($0) }
        let hasAttachTables = try db.tableExists("attachment") && db.tableExists("message_attachment_join")
        let hasHandleJoin = try db.tableExists("chat_handle_join")

        try db.exec("BEGIN")
        defer { try? db.exec("COMMIT") }

        if setupOn { try writeSetupListing(db, stateDir: o.stateDir, hasHandleJoin: hasHandleJoin, now: now) }

        var state = loadState(o.stateDir, &health, now: now)
        for k in state.threads.keys where cfg.threads[k] == nil { state.threads[k] = nil }
        if var f = state.failures {
            for k in f.keys where cfg.threads[k] == nil { f[k] = nil }
            state.failures = f.isEmpty ? nil : f
        }

        // Only threads that at least one agent may read are ever opened.
        var readers: [String: [String]] = [:]
        for (agent, a) in cfg.agents { for t in a.threads { readers[t, default: []].append(agent) } }

        if !readers.isEmpty {
            // Without the model, records that need none (retractions, attachments, membership) still go out.
            let summarizer: Summarizer
            do {
                summarizer = try makeSummarizer(o)
                health.model = "available"
            } catch {
                summarizer = OfflineSummarizer(why: "\(error)")
                health.model = "unavailable: \(error)"
            }
            for alias in readers.keys.sorted() {
                var th = ThreadHealth()
                let run = ThreadRun(alias: alias, cfg: cfg.threads[alias]!, agents: readers[alias]!.sorted(), db: db,
                                    cols: cols, hasAttachTables: hasAttachTables, hasHandleJoin: hasHandleJoin,
                                    summarizer: summarizer, now: now, stateDir: o.stateDir,
                                    failures: state.failures?[alias] ?? [:], currentConfig: readConfig)
                do {
                    try await run.process(state: &state, health: &th)
                } catch {
                    th.ok = false
                    th.error = "\(error)"
                    log.error("thread=\(alias, privacy: .public) error: \(String(describing: error), privacy: .public)")
                }
                // Failure counts are kept even when the thread failed: that's what lets the next runs move past it.
                var f = state.failures ?? [:]
                f[alias] = run.failures.isEmpty ? nil : run.failures
                state.failures = f.isEmpty ? nil : f
                try saveState(state, o.stateDir)
                health.threads[alias] = th
            }
        }
        // A revoke saved while this run was going: clean again with the config as it is now.
        try cleanOutbox(try readConfig(), stateDir: o.stateDir, now: now)
        try saveState(state, o.stateDir)
        health.ok = health.threads.values.allSatisfy { $0.ok }
    } catch {
        health.ok = false
        health.error = "\(error)"
        log.error("run failed: \(String(describing: error), privacy: .public)")
    }
    health.run_finished = iso(Date())
    if health.ok { health.last_ok = health.run_finished }
    try? writeHealth(health, o.stateDir)
    log.notice("run end ok=\(health.ok, privacy: .public)")
    return health.ok ? 0 : 1
}

func makeSummarizer(_ o: Options) throws -> Summarizer {
    #if TESTING
    if o.summarizer == "fake" { return FakeSummarizer(stateDir: o.stateDir) }
    if o.summarizer == "offline" { throw SumError.offline("test: no model") }
    #endif
    return try AppleSummarizer()
}

func writeSetupListing(_ db: ChatDB, stateDir: String, hasHandleJoin: Bool, now: Date) throws {
    let hasMsgDate = try db.columns("chat_message_join").contains("message_date")
    let lastExpr = hasMsgDate
        ? "(SELECT MAX(message_date) FROM chat_message_join WHERE chat_id = c.ROWID)"
        : "(SELECT MAX(m.date) FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = c.ROWID)"
    let rows = try db.rows("SELECT c.ROWID, c.guid, c.display_name, c.style, c.service_name, \(lastExpr) AS last FROM chat c ORDER BY last DESC LIMIT 60")
    var chats: [SetupChat] = []
    for (i, r) in rows.enumerated() {
        var members: [String] = []
        if hasHandleJoin {
            members = try db.rows("SELECT h.id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id WHERE j.chat_id = ? ORDER BY h.id",
                                  [.int(r.int(0))]).compactMap { $0.text(0) }.map { cleanText($0, maxChars: 200, flatten: true).text }
        }
        let last = r.int(5)
        chats.append(SetupChat(n: i + 1, guid: cleanText(r.text(1) ?? "", maxChars: 200).text,
                               name: cleanText(r.text(2) ?? "", maxChars: 60, flatten: true).text,
                               kind: r.int(3) == 43 ? "group" : "1:1",
                               service: cleanText(r.text(4) ?? "", maxChars: 20).text,
                               members: members, last_active: last > 0 ? iso(appleDate(last)) : nil))
    }
    let dir = stateDir + "/setup"
    try ensureDir(dir)
    let listing = SetupListing(generated_at: iso(now),
                               note: "Chat list for imsg-reader-config add-thread. Chat names and member numbers only, no message text. Deleted when setup is turned off. Claude doesn't read this file.",
                               chats: chats)
    try atomicWrite(try jsonData(listing), to: dir + "/chats.json")
}

final class ThreadRun {
    let alias: String
    let cfg: ThreadConfig
    let agents: [String]
    let db: ChatDB
    let cols: Set<String>
    let hasAttachTables: Bool
    let hasHandleJoin: Bool
    let summarizer: Summarizer
    let now: Date
    let stateDir: String
    /// The config as it is now, re-read just before writing, so a revoke saved mid-run is honored.
    let currentConfig: () throws -> ReaderConfig
    var chatIDs: [Int64] = []
    var ts = ThreadState(cursor: 0, seq: 0, unknown: [:], recent: [:])
    /// Nothing sent before this is released, or shown to the model as context.
    var windowStart = Date.distantPast
    static let maxHeld = 500
    /// Message key -> runs in a row the model failed on it.
    var failures: [String: Int]

    init(alias: String, cfg: ThreadConfig, agents: [String], db: ChatDB, cols: Set<String>, hasAttachTables: Bool,
         hasHandleJoin: Bool, summarizer: Summarizer, now: Date, stateDir: String, failures: [String: Int],
         currentConfig: @escaping () throws -> ReaderConfig) {
        self.alias = alias; self.cfg = cfg; self.agents = agents; self.db = db; self.cols = cols
        self.hasAttachTables = hasAttachTables; self.hasHandleJoin = hasHandleJoin
        self.summarizer = summarizer; self.now = now; self.stateDir = stateDir
        self.failures = failures; self.currentConfig = currentConfig
    }

    // MARK: queries. Every message query is limited to this thread's chats, whatever the state file says.

    private var chatFilter: String {
        "m.ROWID IN (SELECT message_id FROM chat_message_join WHERE chat_id IN (\(chatIDs.map(String.init).joined(separator: ","))))"
    }

    private func col(_ c: String, _ fallback: String) -> String { cols.contains(c) ? "m.\(c)" : fallback }

    private var select: String {
        """
        SELECT m.ROWID, m.text, m.attributedBody, h.id, m.date, m.is_from_me,
          \(col("item_type", "0")), \(col("group_action_type", "0")), \(cols.contains("other_handle") ? "oh.id" : "NULL"),
          \(col("associated_message_type", "0")), \(col("cache_has_attachments", "0")), \(col("date_edited", "0")),
          \(col("date_retracted", "0")), \(col("balloon_bundle_id", "NULL")), \(col("group_title", "NULL")), \(col("service", "NULL"))
        FROM message m
        LEFT JOIN handle h ON h.ROWID = m.handle_id
        \(cols.contains("other_handle") ? "LEFT JOIN handle oh ON oh.ROWID = m.other_handle" : "")
        """
    }

    private func fetch(_ whereClause: String, _ binds: [Bind]) throws -> [Msg] {
        try db.rows(select + " WHERE \(chatFilter) AND " + whereClause, binds).map { r in
            Msg(rowid: r.int(0), text: r.text(1), body: r.blob(2), handle: r.text(3), date: r.int(4), fromMe: r.int(5) != 0,
                itemType: r.int(6), groupAction: r.int(7), otherHandle: r.text(8), assocType: r.int(9),
                hasAttach: r.int(10) != 0, edited: r.int(11), retracted: r.int(12), balloon: r.text(13), groupTitle: r.text(14),
                service: r.text(15))
        }
    }

    private var backfillStart: Date { now.addingTimeInterval(-Double(cfg.backfill) * 86400) }

    /// First run: start just before the oldest message sent since `start`. Picked by date, not ROWID,
    /// because ROWID order isn't send order: iCloud can store an old message after newer ones.
    private func initialCursor(from start: Date) throws -> Int64 {
        let newest = try db.rows("SELECT MAX(m.ROWID) FROM message m WHERE \(chatFilter)").first?.int(0) ?? 0
        let rows = try db.rows("SELECT m.ROWID, m.date FROM message m WHERE \(chatFilter) ORDER BY m.date DESC LIMIT 2000")
        var oldest: Int64? = nil
        for r in rows {
            guard appleDate(r.int(1)) >= start else { break }
            oldest = min(oldest ?? r.int(0), r.int(0))
        }
        guard let oldest else { return newest }
        return max(oldest - 1, 0)
    }

    /// The message's text, or nil if it has none worth reading. Only the start is cleaned to decide that.
    private func textOf(_ m: Msg) -> String? {
        if let t = m.text, !cleanText(t, maxChars: 200).text.isEmpty { return t }
        if let b = m.body, let t = textFromAttributedBody(b), !cleanText(t, maxChars: 200).text.isEmpty { return t }
        return nil
    }

    private func attachmentCount(_ m: Msg) throws -> Int {
        guard m.hasAttach else { return 0 }
        guard hasAttachTables else { return 1 }
        return Int(try db.rows("SELECT COUNT(*) FROM message_attachment_join WHERE message_id = ?", [.int(m.rowid)]).first?.int(0) ?? 0)
    }

    private func attachments(_ m: Msg) throws -> String {
        guard m.hasAttach else { return "none" }
        guard hasAttachTables else { return "an attachment" }
        let rows = try db.rows("SELECT a.mime_type, a.uti FROM message_attachment_join j JOIN attachment a ON a.ROWID = j.attachment_id WHERE j.message_id = ?", [.int(m.rowid)])
        if rows.isEmpty { return "none" }
        var counts: [String: Int] = [:]
        for r in rows {
            let mime = (r.text(0) ?? r.text(1) ?? "").lowercased()
            let k = mime.hasPrefix("image") || mime.contains("jpeg") || mime.contains("png") || mime.contains("heic") ? "photo"
                : mime.hasPrefix("video") || mime.contains("movie") ? "video"
                : mime.hasPrefix("audio") ? "audio clip"
                : mime.contains("pdf") ? "PDF" : "file"
            counts[k, default: 0] += 1
        }
        return counts.keys.sorted().map { "\(counts[$0]!) \($0)\(counts[$0]! > 1 ? "s" : "")" }.joined(separator: ", ")
    }

    private func sender(_ fromMe: Bool, _ handle: String?) -> String {
        if fromMe { return "You" }
        guard let h = handle, !h.isEmpty else { return "Unknown sender" }
        if let n = cfg.senders?[h] ?? cfg.senders?[h.lowercased()] { return n }
        let key = String(sha256Hex(Data((alias + "|" + h.lowercased()).utf8)).prefix(16))
        if let l = ts.unknown[key] { return "Unknown member \(l)" }
        let l = letters(ts.unknown.count)
        ts.unknown[key] = l
        return "Unknown member \(l)"
    }

    private func letters(_ n: Int) -> String {
        let a = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ")
        return n < 26 ? String(a[n]) : String(a[(n / 26 - 1) % 26]) + String(a[n % 26])
    }

    private func promptTime(_ v: Int64) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "EEE yyyy-MM-dd HH:mm"
        return f.string(from: appleDate(v))
    }

    /// One message is one prompt line, and brackets can't fake another message's index.
    private func promptSafe(_ s: String) -> String {
        cleanText(s, flatten: true).text.replacingOccurrences(of: "[", with: "(").replacingOccurrences(of: "]", with: ")")
    }

    /// Record ids come from chat.db values, so a batch written twice (a crash before state is saved)
    /// repeats the same ids, while each later edit or unsend of a message gets a new one.
    /// thread:rowid for a message as first seen unchanged; :edit:<date> once it has been edited (also when
    /// that happened before its first record, since after a state reset the unedited record may already be
    /// out); :unsend:<date> for an unsend; :edit:<date>:attachments-removed when its attachments go.
    private func eventID(_ m: Msg, kind: String, change: Change) -> String {
        if kind == "retraction" { return "\(alias):\(m.rowid):unsend:\(m.retracted > 0 ? m.retracted : m.edited)" }
        if change == .attachmentsRemoved { return "\(alias):\(m.rowid):edit:\(m.edited):attachments-removed" }
        if change == .textRemoved { return "\(alias):\(m.rowid):edit:\(m.edited):text-removed" }
        if change == .edit || m.edited > 0 { return "\(alias):\(m.rowid):edit:\(m.edited)" }
        return "\(alias):\(m.rowid)"
    }

    private func record(_ m: Msg, kind: String, summary: String, status: String = "ok", reason: String? = nil,
                        needs: Bool = false, deadline: String? = nil, facts: [String] = [], attach: String = "none",
                        corrects: Int64? = nil, truncated: Bool = false, change: Change = .none) -> Record {
        Record(id: eventID(m, kind: kind, change: change), thread: alias, rowid: m.rowid,
               sender: sender(m.fromMe, m.handle), sent_at: iso(appleDate(m.date)),
               kind: kind, needs_action: needs, deadline: deadline, summary: summary, facts: facts, attachments: attach,
               status: status, reason: reason, corrects: corrects, truncated: truncated ? true : nil,
               service: m.service.map { cleanText($0, maxChars: 20, flatten: true).text })
    }

    private func notSummarized(_ m: Msg, _ reason: String, attach: String = "none", corrects: Int64? = nil, change: Change = .none) -> Record {
        let why = [
            "model_declined": "the on-device model declined it",
            "model_skipped": "the model skipped it",
            "copied_text": "every summary copied the original wording",
            "copied_context": "every summary copied an earlier message's wording",
            "too_long": "it was too long",
            "unreadable": "its text couldn't be read",
            "app_message": "it's an app or rich message the reader can't read",
            "unsupported_language": "the model doesn't support its language",
            "model_error": "the model returned something unusable",
            "model_failed": "the model failed on it in 3 runs in a row",
            "model_unavailable": "the on-device model wasn't available for it for an hour",
            "empty_summary": "the model returned an empty summary",
        ][reason] ?? reason
        return record(m, kind: "not_summarized", summary: "Couldn't summarize this message (\(why)). Read it in Messages.",
                      status: "not_summarized", reason: reason, attach: attach, corrects: corrects, change: change)
    }

    /// Each guid came from a chat list in the user's folder. Check every chat on its own against what the
    /// owner saw for that chat: the same name, and for a named chat members overlapping by at least 75%
    /// (shared members over all members of either); an unnamed chat's members must match exactly. One chat
    /// can't vouch for another. Any mismatch refuses the whole thread before a message is read.
    private func checkExpected(_ chats: [(guid: String, id: Int64, name: String)]) throws {
        guard let expected = cfg.expectations(), expected.values.allSatisfy({ !$0.name.isEmpty || !$0.members.isEmpty }) else {
            if cfg.guids.count > 1 && cfg.expect_chats == nil && (cfg.expect_name != nil || cfg.expect_members != nil) {
                throw Failure("this thread's \(cfg.guids.count) chats were recorded together, so they can't be checked one by one. Nothing was read. Run imsg-reader-config remove-thread, then add-thread again")
            }
            throw Failure("this thread has no recorded chat name and members for each chat; add it with imsg-reader-config add-thread so the reader can check it's the chat you picked")
        }
        guard hasHandleJoin else {
            throw Failure("chat.db has no member table, so the reader can't check this thread's chats against the ones you picked. Nothing was read")
        }
        for (n, chat) in chats.enumerated() {
            let want = expected[chat.guid]!
            let which = chats.count > 1 ? "chat \(n + 1) of \(chats.count) in this thread" : "this thread's chat"
            if nameKey(chat.name) != nameKey(want.name) {
                throw Failure("\(which) isn't named \"\(want.name)\" in chat.db. It may have been renamed, or the chat list was tampered with. Nothing was read. Re-add it with imsg-reader-config")
            }
            let actual = Set(try db.rows("SELECT h.id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id WHERE j.chat_id = ?", [.int(chat.id)])
                .compactMap { $0.text(0) }.map { cleanText($0, maxChars: 200, flatten: true).text.lowercased() })
            let shown = Set(want.members.map { $0.lowercased() })
            let shared = shown.intersection(actual).count, all = shown.union(actual).count
            // An unnamed chat has nothing else to tell it from another, so its members must match exactly.
            if want.name.isEmpty ? shown != actual : shared * 4 < all * 3 {
                throw Failure("\(which) doesn't have the members you saw when you picked it (\(shared) in common of \(all)). Many may have joined or left, or the chat list was tampered with. Nothing was read. Re-add it with imsg-reader-config")
            }
        }
    }

    // MARK: the run

    func process(state: inout ReaderState, health th: inout ThreadHealth) async throws {
        var chats: [(guid: String, id: Int64, name: String)] = []
        for g in cfg.guids {
            for r in try db.rows("SELECT ROWID, display_name FROM chat WHERE guid = ?", [.text(g)]) {
                chatIDs.append(r.int(0))
                chats.append((g, r.int(0), cleanText(r.text(1) ?? "", maxChars: 60, flatten: true).text))
            }
        }
        guard !chatIDs.isEmpty else { throw Failure("no chat in chat.db has this thread's guid") }
        try checkExpected(chats)
        let names = chats.map(\.name)
        th.chats = chatIDs.count
        if hasHandleJoin {
            th.members = Int(try db.rows("SELECT COUNT(DISTINCT handle_id) FROM chat_handle_join WHERE chat_id IN (\(chatIDs.map(String.init).joined(separator: ",")))").first?.int(0) ?? 0)
        }
        let members = th.members
        let joinedNames = names.joined(separator: " | ")
        log.notice("resolve thread=\(self.alias, privacy: .public) chats=\(self.chatIDs.count, privacy: .public) members=\(members, privacy: .public) name=\(joinedNames, privacy: .public)")

        // State built for exactly these chats, added at this time. A thread re-added or pointed at other
        // chats starts over rather than carry a cursor from somewhere else.
        let binding = cfg.guids.sorted().joined(separator: ",") + "|" + (cfg.added_at ?? "")
        var firstRun = true
        if let existing = state.threads[alias], existing.binding == nil || existing.binding == binding {
            ts = existing
            firstRun = false
        }
        ts.binding = binding
        // Nothing sent before the window is ever released, however late it's stored. The window comes from
        // the root-owned config when it has added_at, so editing the state file can't reach older history.
        if ts.window_start == nil { ts.window_start = backfillStart.timeIntervalSince1970 }
        windowStart = cfg.addedAt.map { $0.addingTimeInterval(-Double(cfg.backfill) * 86400) }
            ?? Date(timeIntervalSince1970: ts.window_start!)
        if firstRun { ts.cursor = try initialCursor(from: max(windowStart, backfillStart)) }
        // The highest ROWID chat.db has handed out, even if that message was since deleted.
        var maxRow = try db.rows("SELECT MAX(ROWID) FROM message").first?.int(0) ?? 0
        if try db.tableExists("sqlite_sequence"), let used = try db.rows("SELECT seq FROM sqlite_sequence WHERE name = 'message'").first?.int(0) {
            maxRow = max(maxRow, used)
        }
        if ts.cursor > maxRow {
            throw Failure("this thread's saved position is past the end of chat.db, so chat.db was probably replaced or restored. Nothing was read. Remove the thread and add it again under a new name, so new records can't reuse old ids")
        }

        // New rows, oldest first, plus rows still held from before. Each is released once past its own
        // hold, so a row dated ahead (a sender's clock, a scheduled send) waits alone instead of holding up
        // the rows after it.
        let cutoff = now.addingTimeInterval(-Double(cfg.hold) * 60)
        // No more than 500 rows wait at once. When that many do (the model off for a while in a busy
        // thread), new rows aren't taken in until some go out, so a row is never dropped to make room.
        let heldBefore = Array(Array(Set((ts.held ?? []).filter { $0 <= ts.cursor })).sorted().prefix(ThreadRun.maxHeld))
        let room = min(200, ThreadRun.maxHeld - heldBefore.count)
        var rows = room > 0 ? try fetch("m.ROWID > ? ORDER BY m.ROWID LIMIT \(room)", [.int(ts.cursor)]) : []
        let newCursor = rows.last?.rowid ?? ts.cursor
        if !heldBefore.isEmpty {
            rows = try fetch("m.ROWID IN (\(heldBefore.map(String.init).joined(separator: ",")))", []) + rows
            rows.sort { $0.rowid < $1.rowid }
        }
        var release: [Msg] = []
        var stillHeld: [Int64] = []
        var since = ts.held_since ?? [:]
        var seenAt: [Int64: Double] = [:]
        for m in rows {
            // A row dated within an hour ahead waits for its own hold. One dated further ahead has no real
            // send time to wait on (a clock is off, here or the sender's), so its hold counts from when the
            // reader first saw it.
            let d = appleDate(m.date)
            // A first-seen time in the future (forged, or the clock stepped back) counts as now.
            let first = min(since[String(m.rowid)] ?? now.timeIntervalSince1970, now.timeIntervalSince1970)
            seenAt[m.rowid] = first
            // Your own message dated ahead may be a scheduled send not sent yet, so it waits for its date
            // (up to 15 days, Send Later's limit plus a day). Anyone else's waits one hold from first seen.
            let ownScheduled = m.fromMe && d <= now.addingTimeInterval(15 * 86400)
            let due = d > now.addingTimeInterval(3600) && !ownScheduled ? Date(timeIntervalSince1970: first) <= cutoff : d <= cutoff
            if due { release.append(m) } else { stillHeld.append(m.rowid) }
        }

        var records: [Record] = []
        var pending: [Pending] = []
        // Released messages their sender could still edit or unsend: text, attachments, unreadable ones.
        var watch: [Msg] = []
        for m in release {
            if appleDate(m.date) < windowStart { th.skipped_backfill += 1; continue }
            if m.assocType != 0 { th.reactions += 1; continue }
            if m.itemType != 0 {
                // Messages stores no sender on a rename row, even the owner's own (seen live 2026-11-27), so an
                // event with no sender says what happened without naming anyone.
                let known = m.fromMe || !(m.handle ?? "").isEmpty
                let who = known ? sender(m.fromMe, m.handle) : "Someone"
                switch m.itemType {
                case 1:
                    let other = sender(false, m.otherHandle)
                    records.append(record(m, kind: "membership", summary: m.groupAction == 1 ? "\(who) removed \(other) from the group." : "\(who) added \(other) to the group."))
                case 2:
                    // Redacted before it's cut, so a cut can't leave part of a number or address behind.
                    let title = String(redactContacts(cleanText(m.groupTitle ?? "", maxChars: 200, flatten: true).text).prefix(40)).trimmingCharacters(in: .whitespaces)
                    let summary = title.isEmpty
                        ? (known ? "\(who) removed the group name." : "The group name was removed.")
                        : (known ? "\(who) renamed the group to \"\(title)\"." : "The group was renamed to \"\(title)\".")
                    records.append(record(m, kind: "info", summary: summary))
                case 3:
                    records.append(record(m, kind: "membership", summary: "\(who) left the group or changed its details."))
                default:
                    th.skipped_system += 1
                }
                continue
            }
            let attach = try attachments(m)
            let raw = textOf(m)
            // A photo unsent inside the hold can keep its attachment flag with nothing attached any more. An
            // edited row with no text, body or attachment was unsent; one with a body that can't be read
            // was only edited, and is reported as unreadable below.
            let emptied = try raw == nil && m.hasAttach && hasAttachTables && attachmentCount(m) == 0
            let noBody = (m.body ?? []).isEmpty
            if m.retracted > 0 || (m.edited > 0 && raw == nil && !m.hasAttach && noBody) || emptied {
                // corrects is set even here: after a state reset, the message's first record may already be out.
                records.append(record(m, kind: "retraction", summary: "\(sender(m.fromMe, m.handle)) unsent a message.", corrects: m.rowid))
                continue
            }
            watch.append(m)
            guard let raw else {
                if attach != "none" {
                    records.append(record(m, kind: "info", summary: "\(sender(m.fromMe, m.handle)) sent \(attach).", attach: attach,
                                          corrects: m.edited > 0 ? m.rowid : nil))
                } else {
                    records.append(notSummarized(m, m.balloon != nil ? "app_message" : "unreadable", corrects: m.edited > 0 ? m.rowid : nil))
                }
                continue
            }
            let (text, cut) = modelText(raw)
            pending.append(Pending(id: pending.count, msg: m, text: text, truncated: cut, attach: attach,
                                   corrects: m.edited > 0 ? m.rowid : nil, change: .none))
        }

        // Released messages edited or unsent since: corrections and retractions. The list lives in the state
        // file, so only rows already released (at or below the cursor, past their hold, inside the window)
        // are looked at: a tampered entry can't release a message early or reach older history.
        for k in ts.recent.keys where (Int64(k) ?? .max) > ts.cursor { ts.recent[k] = nil }
        let recentIDs = ts.recent.keys.compactMap { Int64($0) }.sorted()
        var before: [Int64: RecentEntry] = [:]
        var watchedRows: Set<String> = []
        if !recentIDs.isEmpty {
            for m in try fetch("m.ROWID IN (\(recentIDs.map(String.init).joined(separator: ",")))", []) {
                let key = String(m.rowid)
                guard var e = ts.recent[key] else { continue }
                watchedRows.insert(key)
                let sent = appleDate(m.date)
                // Watched for 2 hours from when it was due, so a hold raised later doesn't cut that short.
                let dueAt = max(e.released_at, sent.timeIntervalSince1970 + Double(cfg.hold) * 60)
                if sent < windowStart || now.timeIntervalSince1970 - dueAt > 7200 {
                    ts.recent[key] = nil
                    continue
                }
                // Still inside its hold by its own date (the hold was raised, or the entry is forged): not
                // looked at yet. A row dated more than an hour ahead was released on first-seen time instead.
                if sent > cutoff && sent <= now.addingTimeInterval(3600) { continue }
                before[m.rowid] = e
                let raw = textOf(m)
                // An unsent photo can keep its attachment flag, so a message that had attachments and now
                // has neither text nor attachments counts as unsent too. One that keeps its text but loses
                // its attachments, or keeps its attachments but loses its text, has changed.
                let left = m.hasAttach ? try attachmentCount(m) : 0
                // Left with no text and no attachments (whatever the attachment flag says) after having one
                // or the other: unsent. Losing one of the two while keeping the other is a change.
                let emptied = raw == nil && left == 0 && (e.had_attach == true || e.had_text == true)
                let lostAttachments = e.had_attach == true && raw != nil && left == 0
                let lostText = e.had_text == true && raw == nil && left > 0
                let wasUnreadable = e.unreadable == true
                let who = sender(m.fromMe, m.handle)
                if (m.retracted > 0 && m.retracted != e.retracted) || (!wasUnreadable && m.edited != e.edited && raw == nil && !m.hasAttach) || emptied {
                    records.append(record(m, kind: "retraction", summary: "\(who) unsent an earlier message.", corrects: m.rowid))
                    ts.recent[key] = nil
                    th.corrections += 1
                } else if lostText {
                    records.append(record(m, kind: "correction", summary: "\(who) removed the text of an earlier message; \(try attachments(m)) left.",
                                          attach: try attachments(m), corrects: m.rowid, change: .textRemoved))
                    e.had_text = nil
                    e.edited = m.edited
                    ts.recent[key] = e
                    th.corrections += 1
                } else if wasUnreadable && m.edited != e.edited && raw == nil {
                    // An unreadable message that changed: no text to tell an edit from an unsend, so say so.
                    records.append(notSummarized(m, m.balloon != nil ? "app_message" : "unreadable", corrects: m.rowid, change: .edit))
                    e.edited = m.edited
                    ts.recent[key] = e
                    th.corrections += 1
                } else if m.edited != e.edited || lostAttachments, let raw {
                    let (text, cut) = modelText(raw)
                    pending.append(Pending(id: pending.count, msg: m, text: text, truncated: cut, attach: try attachments(m),
                                           corrects: m.rowid, change: m.edited != e.edited ? .edit : .attachmentsRemoved))
                    e.edited = m.edited
                    if lostAttachments { e.had_attach = nil }
                    e.unreadable = nil
                    ts.recent[key] = e
                    th.corrections += 1
                }
            }
        }
        // Entries whose row is gone (deleted) go too; the rest expire in the loop above.
        for k in ts.recent.keys where !watchedRows.contains(k) { ts.recent[k] = nil }

        // Summarize on device. A message the model failed on this time waits for the next run; everything
        // else goes out now.
        let (outcomes, waiting, offline) = try await summarizeAll(pending)
        var retried: Set<Int64> = []
        for p in pending {
            switch outcomes[p.id] ?? .failed("model_skipped") {
            case .ok(let v):
                // A later change is a "correction"; a message edited before its first record keeps its own kind.
                records.append(record(p.msg, kind: p.change == .none ? v.kind : "correction",
                                      summary: p.corrects == nil ? v.summary : "Edited: " + capWords(v.summary, 272),
                                      needs: v.needsAction, deadline: v.deadline, facts: v.facts, attach: p.attach,
                                      corrects: p.corrects, truncated: p.truncated, change: p.change))
            case .failed(let reason):
                records.append(notSummarized(p.msg, reason, attach: p.attach, corrects: p.corrects, change: p.change))
            case .retry:
                if p.change == .none {
                    retried.insert(p.msg.rowid)
                    stillHeld.append(p.msg.rowid)
                    since[String(p.msg.rowid)] = seenAt[p.msg.rowid]
                } else if let e = before[p.msg.rowid] {
                    ts.recent[String(p.msg.rowid)] = e  // look at the change again next run
                    th.corrections -= 1
                }
            }
        }
        watch.removeAll { retried.contains($0.rowid) }
        th.not_summarized = records.filter { $0.status != "ok" }.count

        // seq comes from the clock (milliseconds x 1000) and never goes below the last one used, so it keeps
        // growing even after the state file is lost or the thread is re-added. Only a value about to
        // overflow (a forged state file) is reset.
        records.sort { ($0.rowid, $0.corrects ?? 0) < ($1.rowid, $1.corrects ?? 0) }
        let base = Int(now.timeIntervalSince1970 * 1000) * 1000
        var next = ts.seq < Int.max - 10_000_000 ? max(base, ts.seq + 1) : base
        for i in records.indices {
            records[i].seq = next
            next += 1
        }
        if !records.isEmpty { ts.seq = next - 1 }

        if !records.isEmpty {
            // A revoke may have been saved while this run summarized: write only to agents that may still
            // read the thread, and nothing at all if the thread itself changed.
            let fresh = try currentConfig()
            guard fresh.threads[alias] == cfg else {
                log.notice("thread=\(self.alias, privacy: .public) changed during the run; nothing written")
                return
            }
            let allowed = Set(fresh.agents.filter { $0.value.threads.contains(alias) }.map(\.key))
            let targets = agents.filter { allowed.contains($0) }
            guard !targets.isEmpty else {
                log.notice("thread=\(self.alias, privacy: .public) no agent may read it any more; nothing written")
                return
            }
            let lines = try records.map { String(decoding: try jsonData($0, pretty: false), as: UTF8.self) }.joined(separator: "\n") + "\n"
            let data = Data(lines.utf8)
            let first = records.map(\.rowid).min()!
            let last = records.map(\.rowid).max()!
            let name = "\(stamp(now))-\(alias)-r\(first)-\(last).jsonl"
            for agent in targets {
                let dir = stateDir + "/outbox/" + agent
                try ensureDir(dir)
                try atomicWrite(data, to: dir + "/" + name)
            }
            log.notice("release thread=\(self.alias, privacy: .public) agents=\(targets.joined(separator: ","), privacy: .public) rows=\(first, privacy: .public)-\(last, privacy: .public) records=\(records.count, privacy: .public) sha256=\(sha256Hex(data), privacy: .public)")
        }

        for m in watch {
            let readable = textOf(m) != nil
            ts.recent[String(m.rowid)] = RecentEntry(edited: m.edited, retracted: m.retracted, released_at: now.timeIntervalSince1970,
                                                     had_attach: m.hasAttach ? true : nil,
                                                     unreadable: !readable && !m.hasAttach ? true : nil,
                                                     had_text: readable && m.hasAttach ? true : nil)
        }
        if ts.recent.count > 500 {
            for k in ts.recent.sorted(by: { $0.value.released_at < $1.value.released_at }).prefix(ts.recent.count - 500).map(\.key) { ts.recent[k] = nil }
        }
        ts.cursor = newCursor
        let held = Array(Set(stillHeld)).sorted()
        ts.held = held.isEmpty ? nil : held
        for r in held { since[String(r)] = seenAt[r] ?? now.timeIntervalSince1970 }
        let heldKeys = Set(held.map(String.init))
        since = since.filter { heldKeys.contains($0.key) }
        ts.held_since = since.isEmpty ? nil : since
        th.held = held.count
        th.messages_released = release.count - retried.count
        th.records = records.count
        th.last_rowid = ts.cursor
        state.threads[alias] = ts
        // Counts are kept only for messages still waiting.
        failures = failures.filter { waiting.contains($0.key) }
        if held.count >= ThreadRun.maxHeld {
            th.ok = false
            th.error = "\(held.count) messages are waiting (for their hold or the model), the most at once, so new messages wait behind them"
        } else if offline > 0 {
            th.ok = false
            th.error = "the on-device model isn't available, so \(offline) message(s) wait for it; everything else went out"
        } else if !retried.isEmpty || !waiting.isEmpty {
            th.ok = false
            th.error = "the model failed on \(waiting.count) message(s); they're tried again on the next runs, and after 3 failed runs (an hour, if the model was unavailable) each is written as not_summarized"
        }
    }

    // MARK: summarizing

    /// One model call per message, with up to 8 earlier messages as context.
    /// Each message's outcome; the failure keys still waiting; how many waited because there was no model.
    private func summarizeAll(_ pending: [Pending]) async throws -> (out: [Int: Outcome], waiting: Set<String>, offline: Int) {
        guard !pending.isEmpty else { return ([:], [], 0) }
        var history: [PromptMsg] = []
        if let firstNew = pending.first(where: { $0.change == .none })?.msg.rowid {
            // Context is only what the thread's window allows: nothing sent before it, and nothing unsent.
            let notReaction = cols.contains("associated_message_type") ? "m.associated_message_type = 0 AND " : ""
            let notSystem = cols.contains("item_type") ? "m.item_type = 0 AND " : ""
            let notUnsent = cols.contains("date_retracted") ? "m.date_retracted = 0 AND " : ""
            // Past its own hold too: a message still inside it may yet be unsent.
            let since = Int64((windowStart.timeIntervalSince1970 - 978_307_200) * 1e9)
            let until = Int64((now.timeIntervalSince1970 - Double(cfg.hold) * 60 - 978_307_200) * 1e9)
            let prior = try fetch("\(notReaction)\(notSystem)\(notUnsent)m.date >= ? AND m.date <= ? AND m.ROWID < ? ORDER BY m.ROWID DESC LIMIT 8",
                                  [.int(since), .int(until), .int(firstNew)])
            for m in prior.reversed() where appleDate(m.date) >= windowStart {
                guard let t = textOf(m) else { continue }
                history.append(PromptMsg(when: promptTime(m.date), sender: sender(m.fromMe, m.handle),
                                         text: promptSafe(modelText(t, limit: 300).text)))
            }
        }
        var out: [Int: Outcome] = [:]
        // A model error other than "too long" or "declined" leaves that message for the next run, and the
        // rest still go out. A message that has failed 3 runs in a row (12 for "unavailable", an hour) is
        // written as not_summarized, so none can hold up its thread. With no model at all, messages just wait.
        var waiting: Set<String> = []
        var offline = 0
        for p in pending {
            // A short message is quoted, not summarized (validate), so it gets no earlier messages to draw on.
            let ctx = p.change == .none && !isShort(p.text) ? Array(history.suffix(8)) : []
            let key = p.change == .none ? String(p.msg.rowid) : "\(p.msg.rowid):\(p.msg.edited):\(p.change)"
            do {
                out[p.id] = try await runOne(p, context: ctx, strict: false)
            } catch let e as SumError {
                if case .offline = e {
                    out[p.id] = .retry
                    offline += 1
                    continue
                }
                var outage = false
                if case .unavailable = e { outage = true }
                let n = (failures[key] ?? 0) + 1
                if n >= (outage ? 12 : 3) {
                    failures[key] = nil
                    log.error("thread=\(self.alias, privacy: .public) rowid=\(p.msg.rowid, privacy: .public) model failed \(n, privacy: .public) runs in a row; written as not_summarized")
                    out[p.id] = .failed(outage ? "model_unavailable" : "model_failed")
                } else {
                    failures[key] = n
                    waiting.insert(key)
                    out[p.id] = .retry
                }
            }
            if p.change == .none {
                history.append(PromptMsg(when: promptTime(p.msg.date), sender: sender(p.msg.fromMe, p.msg.handle),
                                         text: promptSafe(String(p.text.prefix(300)))))
            }
        }
        return (out, waiting, offline)
    }

    /// A message's text as the model sees it: cleaned, on one line, numbers and addresses redacted, then
    /// cut to `limit` characters (2,000). It's redacted with twice that before the cut, so a cut can't leave
    /// part of a number or address behind, and a huge message is never scanned whole.
    private func modelText(_ raw: String, limit: Int = 2000) -> (text: String, truncated: Bool) {
        var span = limit * 2
        while true {
            let clean = cleanText(raw, maxChars: span, flatten: true)
            let red = redactContacts(clean.text)
            if !clean.truncated { return red.count > limit ? (String(red.prefix(limit)).trimmingCharacters(in: .whitespaces), true) : (red, false) }
            // The input was cut, so its end may be half a number or address. Redaction can shorten what comes
            // before it, so look at more input until that end lies well past what's kept.
            if red.count >= limit + 400 || span >= 1_000_000 {
                let keep = red.count >= limit + 400 ? limit : max(0, red.count - 400)
                return (String(red.prefix(keep)).trimmingCharacters(in: .whitespaces), true)
            }
            span *= 2
        }
    }

    /// The week after the message, so "Saturday" is a lookup: "Wed 2026-11-18 (this message), Thu 2026-11-19, ..."
    private func days(after v: Int64) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "EEEE yyyy-MM-dd"
        let start = appleDate(v)
        var parts = [f.string(from: start) + " (the message's day)"]
        for i in 1...7 {
            if let d = Calendar.current.date(byAdding: .day, value: i, to: start) { parts.append(f.string(from: d)) }
        }
        return parts.joined(separator: ", ")
    }

    private func runOne(_ p: Pending, context: [PromptMsg], strict: Bool) async throws -> Outcome {
        let msg = PromptMsg(when: promptTime(p.msg.date), sender: sender(p.msg.fromMe, p.msg.handle), text: promptSafe(p.text))
        let item: ModelItem
        do {
            item = try await summarizer.summarize(days: days(after: p.msg.date), context: context, message: msg, strict: strict)
        } catch SumError.tooLarge {
            if !context.isEmpty { return try await runOne(p, context: [], strict: strict) }
            return .failed("too_long")
        } catch SumError.declined(let reason) {
            // Earlier messages can trip the model's guardrails too; try once with this message alone.
            if !context.isEmpty { return try await runOne(p, context: [], strict: strict) }
            return .failed(reason)
        }
        let v = validate(item, p, context: context, strict: strict)
        if case .failed(let why) = v {
            if ["copied_text", "copied_facts", "copied_context"].contains(why), !strict {
                return try await runOne(p, context: context, strict: true)
            }
            // Still quoting an earlier message: try once more without them, so there's nothing to quote.
            if why == "copied_context", !context.isEmpty {
                return try await runOne(p, context: [], strict: true)
            }
        }
        return v
    }

    private func validate(_ it: ModelItem, _ p: Pending, context: [PromptMsg], strict: Bool) -> Outcome {
        // Redacted before the cap, so the cap holds for what's written.
        var s = capWords(redactContacts(cleanText(it.summary, flatten: true).text), 280)
        // A message of 12 words or fewer is quoted as written (cleaned and redacted, as the model saw it): no
        // summary is shorter, and the model fills a short one in from the context or the dates line (live,
        // 2026-11-27: a photo captioned "Sage" became "Sage asks for a response by Friday"). The model still
        // gives the kind and needs_action, and a message it reads as addressed to an AI is still replaced.
        if isShort(p.text) {
            s = s.lowercased().contains("addressed to an ai assistant") ? aiAddressedSummary : capWords("\"" + p.text + "\"", 280)
        }
        if s.isEmpty { return .failed("empty_summary") }
        // The copy check is for long messages: a short text can only be summarized in roughly its own
        // words, but a long one must not leave the Mac verbatim. Over 40 words, no 10-word run may survive.
        let sourceTokens = tokens(p.text)
        let long = sourceTokens.count > 40
        if long && sharesRun(s, p.text, 10) { return .failed("copied_text") }
        let kind = modelKinds.contains(it.kind ?? "") ? it.kind! : "info"
        // Facts must come from this message, not from the earlier messages shown as context: at least half of
        // each one's words, or all of them for a short message, where an added word is all the model can add
        // ("Practice is at 6pm on Wednesday", seen with the real model).
        let known = Set(sourceTokens)
        let short = isShort(p.text)
        var facts = Array((it.facts ?? []).map { capWords(redactContacts(cleanText($0, flatten: true).text), factChars) }.filter { f in
            let t = tokens(f)
            let ours = t.filter { known.contains($0) }.count
            return !t.isEmpty && (short ? ours == t.count : ours * 2 >= t.count)
        }.prefix(5))
        // Facts carry message words too, so the copy rule covers the summary and facts together.
        // After the strict retry, a summary that passes on its own keeps going without its facts.
        if long && !facts.isEmpty && sharesRun(([s] + facts).joined(separator: " "), p.text, 10) {
            if !strict { return .failed("copied_facts") }
            facts = []
        }
        // The earlier messages shown as context are other messages, often other people's: their words must
        // not come out under this message's sender. No run of 10 of their words, or all of a shorter one
        // (from 2 words: "code 4471").
        let earlier = context.map(\.text).filter { tokens($0).count >= 2 }
        // Any number of 3 or more digits from an earlier message that this one doesn't contain ("the code
        // 4417") counts as copying too, however it's worded.
        let own = Set(tokens(p.text))
        let theirNumbers = Set(context.flatMap { tokens($0.text) }.filter { $0.filter(\.isNumber).count >= 3 }).subtracting(own)
        // Runs the message itself contains don't count: "running late" after "running late" is its own words.
        func copiesEarlier(_ x: String) -> Bool {
            earlier.contains { sharesRun(x, $0, min(10, tokens($0).count), except: p.text) } || tokens(x).contains(where: theirNumbers.contains)
        }
        if copiesEarlier(s) { return .failed("copied_context") }
        if !facts.isEmpty, copiesEarlier(([s] + facts).joined(separator: " ")) {
            if !strict { return .failed("copied_context") }
            facts = []
        }
        // Phone numbers and email addresses typed into a message stay on the Mac like the senders' own.
        facts = facts.map(redactContacts).filter { !tokens($0.replacingOccurrences(of: redactedPhone, with: "")
            .replacingOccurrences(of: redactedEmail, with: "")).isEmpty }
        // A deadline has to be a real date near the message, two days before it to six months after, and the
        // message has to name a day or date: the model otherwise takes one from the dates line.
        var deadline: String? = nil
        if let d = it.deadline, let day = isoDay(d), namesADay(p.text) {
            let sent = appleDate(p.msg.date)
            if day >= sent.addingTimeInterval(-2 * 86400) && day <= sent.addingTimeInterval(183 * 86400) { deadline = d }
        }
        return .ok(Validated(summary: redactContacts(s), kind: kind, needsAction: it.needs_action ?? false, deadline: deadline, facts: facts))
    }
}

let redactedPhone = "(phone number)"
let redactedEmail = "(email address)"
// The email patterns start only where a word starts (the lookbehind), and the possessive ++ never gives
// back, so a long run of letters is scanned once.
// The part before the @ may use any character an address allows there, slashes included ("pat1/2@...").
private let localPart = #"[\p{L}\p{N}._%+\-/!#$&'*=?^`{|}~]"#
private let label = #"[\p{L}\p{N}_-]"#
private let commonTLDs = "com|net|org|edu|gov|mil|io|co|us|uk|ca|au|nz|ie|de|fr|es|it|nl|be|ch|at|se|no|dk|fi|pl|pt|jp|cn|kr|tw|hk|sg|in|ru|br|mx|me|info|biz|app|dev"
// Written plainly: pat@example.com, pat@my_domain.com.
private let emailPattern = try! NSRegularExpression(pattern: "(?<!\(localPart))\(localPart)++@\(label)+(?:\\.\(label)+)*\\.\\p{L}{2,}")
// Spaces around the @, or a space before a dot ("pat @ acme-corp .com", "pat @ example . com"), with a
// common lowercase ending, after a domain with a letter in it. A dot with a space only after it just ends a
// sentence, so "Meet @ school. info night" and "Game @ 6. Be there" stay as written.
private let spacedEmailPattern = try! NSRegularExpression(pattern: "(?<!\(localPart))\(localPart)++\\s*@\\s*(?=[\\p{N}_-]*\\p{L})\(label)+(?:(?:\\.|\\s+\\.\\s*)\(label)+)*(?:\\.|\\s+\\.\\s*)(?:\(commonTLDs))(?![\\p{L}\\p{N}])")
// Disguised endings: "pat@acme. com", "pat@acme dot com", "pat@acme[.]com", "pat@acme(.)com", "pat@acme,com".
private let disguisedEmailPattern = try! NSRegularExpression(pattern: "(?<!\(localPart))\(localPart)++@\\p{L}\(label)*+(?=(?:\\s*[.,]\\s*|\\s*\\[\\.\\]\\s*|\\s*\\(\\.\\)\\s*|\\s+(?i:dot)\\s+)(?:\(commonTLDs))(?![\\p{L}\\p{N}]))")
// No ending at all only counts for a known mail provider ("pat@gmail", "li.wei@qq"), so "lunch@noon" stays.
private let bareEmailPattern = try! NSRegularExpression(pattern: "(?<!\(localPart))\(localPart)++@(?i:gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|protonmail|proton|gmx|web|orange|laposte|libero|qq|163|126|sina|naver|daum|hanmail|yandex|rambler|comcast|verizon|sbcglobal|bellsouth|btinternet|bigpond|zoho|fastmail|tutanota)(?![\\p{L}\\p{N}])")
// Set aside, after emails and before numbers: ISO, slash and dotted dates, and season ranges like 2025-2026.
private let protectedPatterns = [
    #"(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)"#,
    #"(?<![\d.])\d{1,2}\.\d{1,2}\.(?:\d{4}|\d{2})(?![\d.])"#,
    #"(?<![\d/])\d{1,2}/\d{1,2}(?:/(?:\d{4}|\d{2}))?(?![\d/])"#,
    #"(?<!\d)(?:19|20)\d{2}\s?-\s?(?:(?:19|20)\d{2}|\d{2})(?!\d)"#,
].map { try! NSRegularExpression(pattern: $0) }
// 617,555,0142 and 617:555:0142. Commas and colons aren't general separators: they'd join jersey lists
// and times to a number.
private let groupedNumberPattern = try! NSRegularExpression(pattern: #"(?<!\d)\d{3}[,:]\s?\d{3}[,:]\s?\d{4}(?!\d)"#)
// A run of digits joined by spaces, brackets, dots, slashes, underscores, dashes, stars, bullets, bars or
// tildes. It may touch letters ("Phone:6175550142", "0142ext") but doesn't start inside another number or
// in a time's minutes (7:45).
private let numberRunPattern = try! NSRegularExpression(pattern: #"(?<!\d)(?<!\d:)\+?\(?\d(?:[\d ()./_*•|~·-]*\d)?"#)

/// Only what changes how a number or address is spelled: full-width forms become plain ones, superscript
/// and circled digits plain digits, every dash a hyphen and every space a space, and marks drawn on a digit
/// (a keycap, an underline) are dropped. Anything else, like "5½", is left as written.
private func normalizedForRedaction(_ s: String) -> String {
    var out = String.UnicodeScalarView()
    var afterDigit = false
    for u in s.unicodeScalars {
        let cat = u.properties.generalCategory
        if afterDigit && (cat == .nonspacingMark || cat == .enclosingMark) { continue }
        var c = u
        if (0xFF01...0xFF5E).contains(u.value) { c = Unicode.Scalar(u.value - 0xFEE0)! }
        else if u.value == 0xFE6B { c = "@" }
        else if u.value == 0x3002 || u.value == 0xFF61 || u.value == 0xFE52 { c = "." }  // ideographic and small full stops
        else if cat == .dashPunctuation || u.value == 0x2212 { c = "-" }
        else if cat == .spaceSeparator { c = " " }
        else if cat == .otherNumber, let v = u.properties.numericValue, v >= 0, v <= 9, v == v.rounded() {
            c = Unicode.Scalar(UInt8(48 + Int(v)))
        }
        afterDigit = c.properties.numericType == .decimal
        out.append(c)
    }
    return String(out)
}

/// A digit run is a phone number if it has 10 or more digits, however it's grouped (06 12 34 56 78,
/// 6 1 7 5 5 5 0 1 4 2); or 7 to 9 digits in one group ("5550142"), in groups of 2 or more ("612 345 678",
/// "12 34 56 78"), after a +, or with a 3-4 or 4-4 pair of groups in it ("1 555 0142"). That leans toward
/// privacy: a list of numbers adding up to that many digits (jersey numbers, a long score line) is taken
/// for a phone number too. Lists with single digits under 10 digits in all ("ages 8 9 10 11") stay.
private func looksLikePhone(_ run: String) -> Bool {
    let groups = run.split(whereSeparator: { !$0.isNumber }).map(\.count)
    let digits = groups.reduce(0, +)
    if digits >= 10 { return true }
    guard digits >= 7 else { return false }
    if groups.count == 1 || groups.allSatisfy({ $0 >= 2 }) || run.hasPrefix("+") { return true }
    return zip(groups, groups.dropFirst()).contains { ($0 == 3 || $0 == 4) && $1 == 4 }
}

/// Replaces email addresses and phone numbers with "(email address)" and "(phone number)". Each pattern
/// runs on the text with earlier matches blanked out, so a date can't split an email or a number, and the
/// result is built in one pass. It's pattern matching, so it's best effort: numbers written as words
/// ("six one seven") aren't caught.
func redactContacts(_ s: String) -> String {
    let text = normalizedForRedaction(s)
    var units = Array(text.utf16)
    var hits: [(range: NSRange, with: String?)] = []  // nil: keep as written
    func scan(_ re: NSRegularExpression, _ decide: (String) -> String??) {
        let masked = String(decoding: units, as: UTF16.self)
        let ns = masked as NSString
        for m in re.matches(in: masked, range: NSRange(location: 0, length: ns.length)) {
            guard let action = decide(ns.substring(with: m.range)) else { continue }
            hits.append((m.range, action))
            for i in m.range.location..<(m.range.location + m.range.length) { units[i] = 1 }
        }
    }
    scan(emailPattern) { _ in .some(redactedEmail) }
    scan(spacedEmailPattern) { _ in .some(redactedEmail) }
    scan(disguisedEmailPattern) { _ in .some(redactedEmail) }
    scan(bareEmailPattern) { _ in .some(redactedEmail) }
    for re in protectedPatterns { scan(re) { _ in .some(nil) } }
    scan(groupedNumberPattern) { _ in .some(redactedPhone) }
    scan(numberRunPattern) { hit in looksLikePhone(hit) ? .some(redactedPhone) : nil }
    guard !hits.isEmpty else { return text }
    let ns = text as NSString
    var out = ""
    var pos = 0
    for h in hits.sorted(by: { $0.range.location < $1.range.location }) {
        out += ns.substring(with: NSRange(location: pos, length: h.range.location - pos))
        out += h.with ?? ns.substring(with: h.range)
        pos = h.range.location + h.range.length
    }
    out += ns.substring(from: pos)
    return out
}

func tokens(_ s: String) -> [String] {
    s.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init)
}

/// How chat names are compared: capitals and spacing don't count (an iPhone capitalized "imsg test" when a
/// group was renamed back, live 2026-11-27). The members check still has to pass.
func nameKey(_ s: String) -> String { s.lowercased().split(whereSeparator: \.isWhitespace).joined(separator: " ") }

/// Messages this short are quoted as written instead of summarized.
let shortWords = 12
func isShort(_ text: String) -> Bool { tokens(text).count <= shortWords }

/// Facts are cut at this many characters (40 cut "bus leaves Westfield rink lot at..." before its time).
let factChars = 80

/// True if the text names a day or a date: a weekday, a month, today, tomorrow, a weekend, a number of
/// days or weeks, or a written date. Loose on purpose: it only stops a deadline the message never gave.
func namesADay(_ text: String) -> Bool {
    let t = text.lowercased()
    let words = Set(tokens(t))
    let dayWords: Set<String> = [
        "mon", "monday", "tue", "tues", "tuesday", "wed", "weds", "wednesday", "thu", "thur", "thurs", "thursday",
        "fri", "friday", "sat", "saturday", "sun", "sunday", "today", "tonight", "tomorrow", "tmrw", "tmw", "tomorow",
        "weekend", "week", "weeks", "day", "days", "month", "months", "jan", "january", "feb", "february", "mar",
        "march", "apr", "april", "may", "jun", "june", "jul", "july", "aug", "august", "sep", "sept", "september",
        "oct", "october", "nov", "november", "dec", "december", "eod", "eow", "noon", "midnight", "morning",
        "afternoon", "evening",
    ]
    if !words.isDisjoint(with: dayWords) { return true }
    return t.range(of: #"\d{1,4}\s*[/.-]\s*\d{1,2}|\b\d{1,2}(st|nd|rd|th)\b"#, options: .regularExpression) != nil
}

/// True if `a` contains a run of `n` consecutive words from `b` that `except` doesn't also contain.
func sharesRun(_ a: String, _ b: String, _ n: Int, except: String? = nil) -> Bool {
    let tb = tokens(b), ta = tokens(a)
    guard tb.count >= n, ta.count >= n else { return false }
    func grams(_ t: [String]) -> Set<String> {
        guard t.count >= n else { return [] }
        return Set((0...(t.count - n)).map { t[$0..<($0 + n)].joined(separator: " ") })
    }
    let theirs = grams(tb).subtracting(except.map { grams(tokens($0)) } ?? [])
    for i in 0...(ta.count - n) where theirs.contains(ta[i..<(i + n)].joined(separator: " ")) { return true }
    return false
}

func isoDay(_ s: String) -> Date? {
    guard s.count == 10 else { return nil }
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "yyyy-MM-dd"
    f.isLenient = false
    return f.date(from: s)
}
