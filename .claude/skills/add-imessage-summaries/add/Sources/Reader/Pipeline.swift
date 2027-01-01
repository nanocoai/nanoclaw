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
    let quoted: Bool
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
                        corrects: Int64? = nil, truncated: Bool = false, change: Change = .none, quoted: Bool = false) -> Record {
        Record(id: eventID(m, kind: kind, change: change), thread: alias, rowid: m.rowid,
               sender: sender(m.fromMe, m.handle), sent_at: iso(appleDate(m.date)),
               kind: kind, needs_action: needs, deadline: deadline, summary: summary, quoted: quoted, facts: facts, attachments: attach,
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
            "contact_details": "it may hold a phone number or email address",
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
                    let named = String(redactContacts(cleanText(m.groupTitle ?? "", maxChars: 200, flatten: true).text).prefix(40))
                        .trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "[", with: "(").replacingOccurrences(of: "]", with: ")")
                    let title = straightened(named)
                    // A name that still looks like a number or an address after redaction isn't shown.
                    let withheld = stillLooksLikeContact(title)
                    let summary = title.isEmpty
                        ? (known ? "\(who) removed the group name." : "The group name was removed.")
                        : withheld ? (known ? "\(who) renamed the group (name withheld)." : "The group was renamed (name withheld).")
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
                                      corrects: p.corrects, truncated: p.truncated, change: p.change, quoted: v.quoted))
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
            // Up to 64,000 characters of input: a longer message is cut there, so a huge one can't stall a run.
            if red.count >= limit + 400 || span >= 64_000 {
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
        // The model is asked to answer with one fixed sentence for a message addressed to an AI. It rarely does
        // (0 of 7 short instructions to an assistant, real model, 2026-11-27), so this is no safeguard: the
        // agent's own instructions are. When it does, nothing else from that answer goes out.
        let toAnAI = s.range(of: #"addressed to (?:an? |the )?ai assistant"#, options: [.regularExpression, .caseInsensitive]) != nil
        // A message of 12 words or fewer, and 80 characters or fewer, is quoted as written: cleaned and redacted,
        // brackets rewritten, as the model saw it. No summary is shorter, and the model filled short ones in from
        // the context or the dates line (live, 2026-11-27: a photo captioned "Sage" became "Sage asks for a
        // response by Friday"). Characters count too, since Chinese or Japanese has no spaces between words.
        let quoted = !toAnAI && isShort(p.text)
        // Double quotes inside become single ones, so the quote can't seem to end early ("Fine" - You replied: "yes").
        if toAnAI { s = aiAddressedSummary } else if quoted {
            s = capWords("\"" + straightened(promptSafe(p.text)) + "\"", 280)
        }
        if s.isEmpty { return .failed("empty_summary") }
        // The copy check is for long messages: a short text can only be summarized in roughly its own
        // words, but a long one must not leave the Mac verbatim. Over 40 words, no 10-word run may survive.
        let sourceTokens = tokens(p.text)
        let long = sourceTokens.count > 40
        if long && sharesRun(s, p.text, 10) { return .failed("copied_text") }
        let kind = toAnAI ? "info" : modelKinds.contains(it.kind ?? "") ? it.kind! : "info"
        // Facts must come from this message, not from the earlier messages shown as context: at least half of
        // each one's words. A quote has none: they'd only be pieces of it.
        let known = Set(sourceTokens)
        var facts = toAnAI || quoted ? [] : Array((it.facts ?? []).map { capWords(redactContacts(cleanText($0, flatten: true).text), factChars) }.filter { f in
            let t = tokens(f)
            return !t.isEmpty && t.filter { known.contains($0) }.count * 2 >= t.count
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
        let earlier = context.map(\.text).filter { tokens($0).count >= 2 && $0.count >= 4 }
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
        // 80 characters a fact and 160 in all, so facts can't carry most of a long message's wording.
        var kept: [String] = []
        var total = 0
        for f in facts where total + f.count <= factTotalChars { kept.append(f); total += f.count }
        facts = kept
        var deadline: String? = nil
        if !toAnAI, let d = it.deadline, let day = isoDay(d), deadlineFits(day, text: p.text, sent: appleDate(p.msg.date)) { deadline = d }
        let summary = redactContacts(s)
        // A second look, built apart from the redactor: a fact that still looks like a phone number or an
        // address is dropped, and a summary that does isn't sent at all; the owner reads it in Messages.
        facts.removeAll(where: stillLooksLikeContact)
        if stillLooksLikeContact(summary) { return .failed("contact_details") }
        return .ok(Validated(summary: summary, kind: kind, needsAction: toAnAI ? false : it.needs_action ?? false, deadline: deadline,
                             facts: facts, quoted: quoted))
    }
}

let redactedPhone = "(phone number)"
let redactedEmail = "(email address)"
// The email patterns start only where a word starts (the lookbehind), and the possessive ++ never gives
// back, so a long run of letters is scanned once.
// The part before the @ may use any character an address allows there, slashes included ("pat1/2@..."),
// except %, so a URL-encoded @ (%40) still ends it, and braces, so "pat{at}example" isn't one long name. Marks count as letters, so a Devanagari or Thai name
// keeps its vowel signs.
private let localPart = #"[\p{L}\p{M}\p{N}._+\-/!#$&'’*=?^`|~]"#
private let label = #"[\p{L}\p{M}\p{N}_-]"#
private let commonTLDs = "(?i:com|net|org|edu|gov|mil|io|co|us|uk|ca|au|nz|ie|de|fr|es|it|nl|be|ch|at|se|no|dk|fi|pl|pt|jp|cn|kr|tw|hk|sg|in|ru|br|mx|me|info|biz|app|dev)"
// Endings that aren't everyday words, for a bare " at " with "dot" spelled out ("pat at example dot cz"), so "meet
// at some point next week", "at some point in time" and "at that punt return" stay.
private let wordlessTLDs = "(?i:com|net|org|edu|gov|mil|io|uk|ca|au|nz|ie|de|fr|es|nl|ch|se|dk|fi|pl|pt|jp|cn|kr|tw|hk|sg|ru|br|mx|cz|sk|hu|ro|eu|gr|tr|ua|il|za|ar|cl|lu|lt|lv|ee|si|hr|rs|bg|info|biz)"
// After a full stop and a space, only endings no sentence starts with: "pat at example. com", but "Game at 6. Be
// there", "We're at home. No rush" and "Dinner at 7. Me and Joe" stay.
private let sentenceSafeTLDs = "(?i:com|org|edu|gov)"
// Endings safe to take after a comma or a dot and a space, the ones that aren't words: a two-letter one there
// usually is ("Party@ours, no gifts", "Meet@school. info night", "Pickup@school, at 3").
private let strongTLDs = "(?i:com|net|org|edu|gov|io|uk|jp|au|nz|fr|ru|cn)"
// An @ written plainly or URL-encoded (mailto:pat%40example.com).
private let at = "(?:@|%40)"
// Scripts written without spaces, whose letters can follow an address straight away ("…@example.comまで").
private let noSpaceScripts = #"\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}"#
// Any ending, in any script but those: .cz, .eu, .भारत. Used where the rest of the address is clear enough
// ("(at)", a spelled or bracketed dot, a plain dot right after a domain).
private let anyTLD = "[\\p{L}--[\(noSpaceScripts)]][[\\p{L}\\p{M}]--[\(noSpaceScripts)]]+"
// Where an address ends: not inside a longer word, except one in a script written without spaces.
private let addressEnd = "(?![[\\p{L}\\p{N}]--[\(noSpaceScripts)]])"
// "dot" spelled out or bracketed, in English and the languages that write addresses this way.
private let dotWords = "(?i:dot|punktum|punkt|punto|punct|punt|point|pont|ponto|tečka|tecka|točka|tocka|bodka|kropka|nokta|titik|точка|piste|prik|pik)"
private let bracketedDot = "(?:\\(\\s?\(dotWords)\\s?\\)|\\[\\s?\(dotWords)\\s?\\]|\\{\\s?\(dotWords)\\s?\\}|<\\s?\(dotWords)\\s?>|\\[\\.\\]|\\(\\.\\))"
private let spelledDot = "(?:\\s*\(bracketedDot)\\s*|\\s+\(dotWords)\\s+)"
// After a bracketed "at", any bracketed word is the dot, whatever the language: "jan(at)bedrijf(punt)nl".
private let anyBracketedWord = "\\s*[(\\[{<]\\s?\\p{L}{2,12}\\s?[)\\]}>]\\s*"
// "at" spelled out: English, and the local names for @ (arroba, arobase, kukac, zavináč, małpa, chiocciola...).
private let atWords = "(?i:at|arroba|arobase|kukac|zavinac|zavináč|malpa|małpa|chiocciola|klammeraffe|snabel-a|apenstaart|ät|собака)"
// The local names for @ that aren't everyday words where they're written, so with a plain dot they're enough:
// "juan arroba empresa.es", "info kukac ceg.hu".
private let foreignAtWords = "(?i:arroba|arobase|kukac|zavinac|zavináč|malpa|małpa|chiocciola|klammeraffe|snabel-a|apenstaart|собака)"
// Written plainly: pat@example.com, pat@my_domain.com.
private let emailPattern = try! NSRegularExpression(pattern: "(?<!\(localPart))\(localPart)++\(at)\(label)+(?:\\.\(label)+)*\\.\(anyTLD)")
// Spaces around the @, or a space before a dot, or a dot spelled out ("pat @ acme-corp .com", "pat @ example
// dot com"), with a common ending in any case, after a domain with a letter in it. A dot with a space only
// after it just ends a sentence, so "Meet @ school. info night" and "Game @ 6. Be there" stay as written.
private let spacedEmailPattern = try! NSRegularExpression(pattern: "(?<!\(localPart))\(localPart)++(?:\(at)\\s*|\\s+\(at)\\s+)(?:/\\s*)?(?=[\\p{N}_-]*\\p{L})\(label)+(?:(?:\\.|\\s+\\.\\s*|\(spelledDot))\(label)+)*(?:\\.\(anyTLD)|(?:\\s+\\.\\s*|\(spelledDot))\(commonTLDs))\(addressEnd)")
// "pat @example.com": a space before the @ only, so an Instagram handle ("IG: @pat.lee", "follow @sharks.hockey")
// stays unless it ends like an address.
private let handleShapedEmailPattern = try! NSRegularExpression(pattern: "(?<!\(localPart))\(localPart)++\\s+\(at)(?![\\s/])(?=[\\p{N}_-]*\\p{L})\(label)+(?:(?:\\.|\\s+\\.\\s*|\(spelledDot))\(label)+)*(?:\\.(?:\(commonTLDs)|\(wordlessTLDs))|(?:\\s+\\.\\s*|\(spelledDot))\(commonTLDs))\(addressEnd)")
// Disguised endings: "pat@acme. com", "pat@acme,com", "pat@acme com" or a line break after the dot (only the
// strong endings there), "pat@acme dot com", "pat@acme[.]com", "pat@acme(.)com", any case.
private let disguisedEmailPattern = try! NSRegularExpression(pattern: "(?<!\(localPart))\(localPart)++\(at)\\p{L}\(label)*+(?=(?:\\s*[.,]\\s*(?:/\\s*)?\(strongTLDs)|\\s+\(strongTLDs)|\(spelledDot)\(anyTLD))\(addressEnd))")
// "at" bracketed or spelled: "pat (at) example (dot) com", "pat[at]example.com", "pat at gmail dot com".
// A bare " at " counts only with a spelled-out dot, or before a mail provider ("pat at gmail.com"), so
// "sign up at signupgenius.com" stays.
private let mailProviders = "(?i:gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|att|cox|earthlink|optonline|charter|protonmail|proton|gmx|t-online|web|orange|free|laposte|libero|seznam|wp|mail|qq|163|126|sina|foxmail|naver|daum|hanmail|yandex|rambler|comcast|verizon|sbcglobal|bellsouth|btinternet|bigpond|zoho|fastmail|tutanota)"
// The providers that aren't everyday words, for an address with no ending ("li.wei@qq", "patsmith77 at gmail"), so
// "Away game@Orange", "Practice 6 at Live Oak Park" and "U12 at Orange High" stay.
private let plainProviders = "(?i:gmail|googlemail|yahoo|ymail|hotmail|outlook|msn|icloud|aol|att|cox|earthlink|optonline|protonmail|proton|gmx|t-online|laposte|libero|seznam|qq|163|126|sina|foxmail|naver|daum|hanmail|yandex|rambler|comcast|verizon|sbcglobal|bellsouth|btinternet|bigpond|zoho|fastmail|tutanota)"
// A bracketed "at" in any of those languages, or a bracketed @: "pat (at) example (dot) com", "info(kukac)ceg.hu",
// "pat[@]example.com". "(a)" has patterns of its own below, since lettered choices use it too.
private let bracketedAt = "(?:\\(\\s?\(atWords)\\s?\\)|\\[\\s?\(atWords)\\s?\\]|\\{\\s?\(atWords)\\s?\\}|<\\s?\(atWords)\\s?>|\\[@\\]|\\(@\\)|\\{@\\})"
// A name spelled with dots: "pat dot smith at gmail dot com".
private let spelledLocal = "\(localPart)++(?:\\s+\(dotWords)\\s+\(localPart)++)*"
private let spelledAtPatterns = [
    "(?<!\(localPart))\(spelledLocal)\\s*\(bracketedAt)\\s*\(label)+(?:(?:\\s*\\.\\s*|\(spelledDot)|\(anyBracketedWord))\(label)+)*(?:\\s*\\.\\s*|\(spelledDot)|\(anyBracketedWord))\(anyTLD)\(addressEnd)",
    // A bracketed "at" before a mail provider needs no ending: "pat(at)gmail".
    "(?<!\(localPart))\(spelledLocal)\\s*\(bracketedAt)\\s*\(mailProviders)\(addressEnd)",
    // "(a)" for @, as in "pat(a)example.com" or "pat (a) example (dot) com", but not a full stop that ends a
    // sentence or a provider that's a word, so "Choose (a) Saturday. Or (b) Sunday" and "(a) me (b) you" stay.
    "(?<!\(localPart))\(spelledLocal)\\s*\\(a\\)\\s*\(label)+(?:(?:\\.(?!\\s)|\\s+\\.\\s*|\(spelledDot)|\(anyBracketedWord))\(label)+)*(?:\\.(?!\\s)|\\s+\\.\\s*|\(spelledDot)|\(anyBracketedWord))\(anyTLD)\(addressEnd)",
    "(?<!\(localPart))\(spelledLocal)\\s*\\(a\\)\\s*\(plainProviders)\(addressEnd)",
    // A bare " at " with a bracketed dot takes any ending; with "dot" written as a word, only one that isn't a word.
    "(?<!\(localPart))\(spelledLocal)\\s+\(atWords)\\s+\(label)+(?:(?:\\.|\(spelledDot))\(label)+)*(?:\\s*\(bracketedDot)\\s*\(anyTLD)|\\s+\(dotWords)\\s+(?:\(wordlessTLDs)|\(label)+(?:\\.\(label)+)*\\.\(anyTLD)))\(addressEnd)",
    // The local names for @ aren't everyday words, so with "dot" as a word any ending counts: "pat chiocciola
    // libero punto it".
    "(?<!\(localPart))\(spelledLocal)\\s+\(foreignAtWords)\\s+\(label)+(?:(?:\\.|\(spelledDot))\(label)+)*\(spelledDot)\(anyTLD)\(addressEnd)",
    // A provider with its ending: "pat at gmail.com", "pat at gmail . com", "pat at gmail com"; a full stop and a
    // space only before .com and the like, so "He works at Yahoo. In 2020" stays.
    "(?<!\(localPart))\(localPart)++\\s+\(atWords)\\s+\(mailProviders)(?:\\s*\\.(?!\\s)\(commonTLDs)|\\s+\\.\\s*\(commonTLDs)|\\s*\\.\\s+\(sentenceSafeTLDs)|\\s+(?i:com|net))\(addressEnd)",
    // A spaced dot is no web address: "pat at example . com", "pat at example. com". The domain needs a letter.
    "(?<!\(localPart))\(localPart)++\\s+\(atWords)\\s+(?=[\\p{N}_-]*\\p{L})\(label)+(?:\\s+\\.\\s*\(commonTLDs)|\\s*\\.\\s+\(sentenceSafeTLDs))\(addressEnd)",
    // "patsmith77 at gmail": with no ending, only when the name has a letter and a digit, dot or underscore in it,
    // so "He works at Yahoo now" and "Meet 12.30 at Orange Park" stay.
    "(?<!\(localPart))(?=[\\p{L}\\p{M}\\p{N}._+-]*[\\p{N}._])(?=[\\p{M}\\p{N}._+-]*\\p{L})\(localPart)++\\s+\(atWords)\\s+\(plainProviders)\(addressEnd)",
    // "pat dot lee at gmail": a name spelled with dots before a provider.
    "(?<!\(localPart))\(localPart)++(?:\\s+\(dotWords)\\s+\(localPart)++)+\\s+\(atWords)\\s+\(plainProviders)\(addressEnd)",
    // "juan arroba empresa.es": a local name for @ with a plain dot.
    "(?<!\(localPart))\(localPart)++\\s+\(foreignAtWords)\\s+\(label)+(?:\\.\(label)+)*\\.\(anyTLD)\(addressEnd)",
].map { try! NSRegularExpression(pattern: $0) }
// No ending at all only counts for a known mail provider ("pat@gmail", "li.wei@qq", "pat @ gmail", "pat@gmailcom"),
// so "lunch@noon" stays. Providers that are everyday words ("Dinner@me Friday?", "game@Orange") aren't on this list.
private let bareEmailPattern = try! NSRegularExpression(pattern: "(?<!\(localPart))\(localPart)++\\s*\(at)\\s*\(plainProviders)(?i:com|net)?\(addressEnd)")
// Set aside, after emails and before numbers: ISO and dotted dates, slash dates that are real dates, and
// seasons. A dotted or slash date followed by a space and more digits isn't set aside: 06.12.34 56.78 and
// 06/12 34 56 78 are phone numbers.
private let isoDatePattern = try! NSRegularExpression(pattern: #"(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)"#)
// A date with a digit up to 5 non-letters before or after it is part of a longer number (0471/12.03.45,
// 0471 12.03.45, (0471) / 12.03.45, 0471  /  12.03.45, (06/22) 123-456, 06/22 - 123 456).
private let dottedDatePattern = try! NSRegularExpression(pattern: #"(?<![\d.])(?<!\d[^\p{L}\p{N}]{1,5})(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})(?![\d.])(?![^\p{L}\p{N}]{1,5}\d)"#)
/// A real year, month and day (0471-12-34 and 0612-34-56 are phone numbers, not dates).
private func isYMD(_ y: Int, _ m: Int, _ d: Int) -> Bool { y >= 100 && isYear(y) && (1...12).contains(m) && (1...31).contains(d) }
/// Group `i` of a match, as a number, read from the matched text `hit`.
private func group(_ hit: String, _ m: NSTextCheckingResult, _ i: Int) -> Int {
    guard i < m.numberOfRanges else { return 0 }
    let r = m.range(at: i)
    guard r.location != NSNotFound else { return 0 }
    return Int((hit as NSString).substring(with: NSRange(location: r.location - m.range.location, length: r.length))) ?? 0
}
private let slashDatePattern = try! NSRegularExpression(pattern: #"(?<![\d/])(?<!\d[^\p{L}\p{N}]{1,5})(\d{1,2})/(\d{1,2})(?:/(\d{4}|\d{2}))?(?![\d/])(?![^\p{L}\p{N}]{1,5}\d)"#)
/// A year as written in a date: two digits, or 1900 to 2099, or a Thai Buddhist-era 2500 to 2699. 0 is none.
func isYear(_ y: Int) -> Bool { y < 100 || (1900...2099).contains(y) || (2500...2699).contains(y) }
// Seasons and birth years, set aside only when the years follow each other (2025-2026, 2025-26), so a
// number like 2012-2056 isn't.
private let seasonPattern = try! NSRegularExpression(pattern: #"(?<!\d)(?:19|20)\d{2}\s?[-/]\s?(?:(?:19|20)\d{2}|\d{2})(?!\d)"#)
func yearsFollow(_ s: String) -> Bool {
    let runs = s.split(whereSeparator: { !$0.isNumber }).compactMap { Int(String($0)) }
    guard runs.count == 2 else { return false }
    return runs[1] == runs[0] + 1 || (runs[1] < 100 && runs[1] == (runs[0] + 1) % 100)
}
/// Day and month, either way round, both in range: 11/21, 21/11, 21.11.
private func isDayMonth(_ a: Int, _ b: Int) -> Bool { (1...31).contains(a) && (1...31).contains(b) && min(a, b) <= 12 }
// 617,555,0142, 617:555:0142, 617, 555-0142 and 617 , 555 , 0142. A comma with a space after it ends a
// number otherwise, since it ends an item in a list ("at 4, then 9 and 3"). Hundreds in a list ("Laps 400,
// 800, 1600") aren't a phone number.
private let groupedNumberPattern = try! NSRegularExpression(pattern: #"(?<!\d)\d{3}\s?[,:]\s?\d{3}\s?[-,:.]?\s?\d{4}(?!\d)"#)
// Look-alikes read as digits when they stand next to one (617-555-O142, 555-OO42), and a Japanese long-vowel
// mark between digits as a dash (090ー1234ー5678), and so is the Korean ㅡ. Only for finding numbers: the text
// keeps them.
private let lookAlikePattern = try! NSRegularExpression(pattern: #"(?<=[\d\W_])[OolI\x{30FC}\x{FF70}\x{3161}]+(?=\d)|(?<=\d)[OolI\x{30FC}\x{FF70}\x{3161}]+(?=[\d\W_])"#)
// A number: digits joined by up to 3 of anything that isn't a letter or digit (dashes, dots, slashes,
// brackets, #, emoji, a dot with spaces both sides...), each with up to 3 spaces before it and up to 3 after the
// last ("(069) / 12 34 56"), or by up to 3 spaces alone. A comma, or a dot right after a digit, with a space after it ends the number: it ends a list item or
// a sentence. Dates already set aside break a number too.
private let numberClusterPattern = try! NSRegularExpression(pattern: #"\+?\d+(?:(?:(?:[ \t]{0,3}(?:\.{2,3}|(?<=[ \t])\.(?=[ \t])|[^\p{L}\p{M}\p{N}\s,.\x{1}]|[,.](?![\s\x{1}]|$))){1,3}[ \t]{0,3}|[ \t]{1,3})\d+)*"#)

/// Only what changes how a number or address is spelled: full-width forms become plain ones, superscript
/// and circled digits plain digits, every dash a hyphen and every space a space, and combining marks (a
/// keycap, an underline, a styled-text generator's line under every letter) are dropped. Anything else, like "5½", is left as written. It also says, for
/// each UTF-16 unit it returns, where that came from in `s`, so replacements go into the text as written.
private func normalizedForRedaction(_ s: String) -> (text: String, from: [Int], to: [Int]) {
    var out = String.UnicodeScalarView()
    var from: [Int] = [], to: [Int] = []
    var o = 0
    for u in s.unicodeScalars {
        let n = u.utf16.count
        defer { o += n }
        let cat = u.properties.generalCategory
        if cat == .nonspacingMark || cat == .enclosingMark {
            if !to.isEmpty { to[to.count - 1] = o + n }
            continue
        }
        var c = u
        if (0xFF01...0xFF5E).contains(u.value) { c = Unicode.Scalar(u.value - 0xFEE0)! }
        else if u.value == 0xFE6B { c = "@" }
        else if u.value == 0x3002 || u.value == 0xFF61 || u.value == 0xFE52 || u.value == 0x2024 { c = "." }  // ideographic and small full stops, one dot leader
        else if cat == .dashPunctuation || u.value == 0x2212 || u.value == 0x3161 { c = "-" }
        else if cat == .spaceSeparator { c = " " }
        else if cat == .otherNumber, let v = u.properties.numericValue, v >= 0, v <= 9, v == v.rounded() {
            c = Unicode.Scalar(UInt8(48 + Int(v)))
        }
        out.append(c)
        for _ in 0..<c.utf16.count { from.append(o); to.append(o + n) }
    }
    return (String(out), from, to)
}

/// Digits written in any script, as plain ASCII, so the shapes below can be checked.
private func asciiDigits(_ s: String) -> String {
    String(s.map { ch -> Character in
        if ch.isNumber, let v = ch.wholeNumberValue, (0...9).contains(v) { return Character(String(v)) }
        return ch
    })
}

private let safeShapes = [
    #"^([01]?\d|2[0-3])[.:][0-5]\d$"#,                  // 18:30, 18.30
    #"^\d{1,2}:[0-5]\d(?:\.\d{1,2}|:[0-5]\d)$"#,         // race times, 1:02.45, 1:05:30
    #"^\d{1,2}-\d{1,2}$"#,                              // a score, 25-20
].map { try! NSRegularExpression(pattern: $0) }
// Shapes a range may join: times and dates, so two scores (12-34-56-78) don't pass as a range.
private let rangeShapes = [safeShapes[0], safeShapes[1]]
private let seasonShape = try! NSRegularExpression(pattern: #"^(19|20)\d\d[-/]((19|20)\d\d|\d\d)$"#)
private let dayMonth = try! NSRegularExpression(pattern: #"^(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2}|\d{4}))?$"#)
private let ymdShape = try! NSRegularExpression(pattern: #"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$"#)
private let dmyDashed = try! NSRegularExpression(pattern: #"^(\d{1,2})-(\d{1,2})-(\d{4})$"#)

private func matchesAll(_ s: String, _ res: [NSRegularExpression]) -> Bool {
    let r = NSRange(location: 0, length: (s as NSString).length)
    return res.contains { $0.firstMatch(in: s, range: r) != nil }
}

/// A real date: 11/21, 21.11.2026, 2026-11-21, 11-21-2026. A shape with a month or day out of range isn't one.
private func isDatePiece(_ s: String) -> Bool {
    let r = NSRange(location: 0, length: (s as NSString).length)
    if let m = dayMonth.firstMatch(in: s, range: r) {
        let y = group(s, m, 3)
        return isDayMonth(group(s, m, 1), group(s, m, 2)) && isYear(y)
    }
    if let m = ymdShape.firstMatch(in: s, range: r) { return isYMD(group(s, m, 1), group(s, m, 2), group(s, m, 3)) }
    if let m = dmyDashed.firstMatch(in: s, range: r) { return isDayMonth(group(s, m, 1), group(s, m, 2)) && group(s, m, 3) >= 100 && isYear(group(s, m, 3)) }
    return false
}

/// One piece of a number that's everyday text, not contact details: a time, a date, a score, a season.
private func safePiece(_ s: String) -> Bool {
    if seasonShape.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length)) != nil { return yearsFollow(s) }
    return matchesAll(s, safeShapes) || isDatePiece(s)
}

/// A number of 7 or more digits stays only if it's everyday text: every space-separated piece a time, date,
/// score or season (or a range of two times or dates: 18.30-20.00, 21.11-23.11), or a run of consecutive
/// numbers (hotel rooms 214 215 216, 1042-1043, birth years 2014 2015). Anything else is replaced, so a format
/// nobody listed is over-redacted, which shows, instead of leaking, which doesn't. Each exception is a place a
/// number could hide, so the list is short on purpose: prices, decimals and lists of scores over 2 digits are
/// replaced. Anything over 200 characters, or a piece over 24, is replaced without looking, so a huge run
/// can't slow the reader down.
private func numberIsEveryday(_ raw: String) -> Bool {
    guard raw.count <= 200 else { return false }
    let s = asciiDigits(raw).replacingOccurrences(of: "~", with: "-")
    if s.hasPrefix("+") { return false }
    let runs = s.split(whereSeparator: { !$0.isNumber }).map(String.init)
    // Consecutive numbers, none written with a leading zero (06 07 08 09 10 is a French phone number).
    if runs.count >= 2, runs.allSatisfy({ $0.count <= 6 && !($0.count > 1 && $0.hasPrefix("0")) }) {
        let ns = runs.compactMap { Int($0) }
        if ns.count == runs.count, zip(ns, ns.dropFirst()).allSatisfy({ $1 == $0 + 1 }) { return true }
    }
    var pieces: [String] = []
    for w in s.split(whereSeparator: \.isWhitespace).map(String.init) {
        if ["-", "–", "—"].contains(w), let last = pieces.popLast() { pieces.append(last + "-"); continue }
        if let last = pieces.last, last.hasSuffix("-") { pieces[pieces.count - 1] = last + w; continue }
        pieces.append(w)
    }
    // A piece with no digits is only a separator (15:30 / 16:15 / 17:00).
    pieces.removeAll { !$0.contains(where: \.isNumber) }
    return !pieces.isEmpty && pieces.allSatisfy { p in
        guard p.count <= 24 else { return false }
        if safePiece(p) { return true }
        let parts = p.split(separator: "-", omittingEmptySubsequences: false).map(String.init)
        guard parts.count <= 5 else { return false }
        func rangeEnd(_ x: String) -> Bool { matchesAll(x, rangeShapes) || isDatePiece(x) }
        return parts.count > 1 && (1..<parts.count).contains { i in
            rangeEnd(parts[..<i].joined(separator: "-")) && rangeEnd(parts[i...].joined(separator: "-"))
        }
    }
}

/// What redaction returns when its patterns can't run on a text (the regex engine gave up), so nothing
/// unchecked goes out.
let uncheckedText = "(text withheld: it couldn't be checked for contact details)"

/// Replaces email addresses and phone numbers with "(email address)" and "(phone number)". Each pattern
/// runs on the text with earlier matches blanked out, so a date can't split an email or a number, and the
/// replacements go into the text as written. It's pattern matching, so it's best effort: numbers written
/// as words ("six one seven") aren't caught. Any long number that isn't a time, date, score or season is
/// replaced, phone-shaped or not, and is written "(phone number)".
func redactContacts(_ s: String) -> String {
    let (text, from, to) = normalizedForRedaction(s)
    var units = Array(text.utf16)
    var hits: [(range: NSRange, with: String?)] = []  // nil: keep as written
    var failed = false
    func scan(_ re: NSRegularExpression, on probe: [UInt16]? = nil, _ decide: (String, NSTextCheckingResult) -> String??) {
        let masked = String(decoding: probe ?? units, as: UTF16.self)
        let ns = masked as NSString
        var found: [NSTextCheckingResult] = []
        re.enumerateMatches(in: masked, options: [.reportCompletion], range: NSRange(location: 0, length: ns.length)) { m, flags, _ in
            if flags.contains(.internalError) { failed = true }
            if let m { found.append(m) }
        }
        for m in found {
            guard let action = decide(ns.substring(with: m.range), m) else { continue }
            hits.append((m.range, action))
            for i in m.range.location..<(m.range.location + m.range.length) { units[i] = 1 }
        }
    }
    scan(emailPattern) { _, _ in .some(redactedEmail) }
    scan(spacedEmailPattern) { _, _ in .some(redactedEmail) }
    scan(handleShapedEmailPattern) { _, _ in .some(redactedEmail) }
    scan(disguisedEmailPattern) { _, _ in .some(redactedEmail) }
    for re in spelledAtPatterns { scan(re) { _, _ in .some(redactedEmail) } }
    scan(bareEmailPattern) { _, _ in .some(redactedEmail) }
    scan(isoDatePattern) { hit, m in isYMD(group(hit, m, 1), group(hit, m, 2), group(hit, m, 3)) ? .some(nil) : nil }
    scan(dottedDatePattern) { hit, m in
        (1...31).contains(group(hit, m, 1)) && (1...12).contains(group(hit, m, 2)) && isYear(group(hit, m, 3)) ? .some(nil) : nil
    }
    scan(slashDatePattern) { hit, m in isDayMonth(group(hit, m, 1), group(hit, m, 2)) && isYear(group(hit, m, 3)) ? .some(nil) : nil }
    scan(seasonPattern) { hit, _ in yearsFollow(hit) ? .some(nil) : nil }
    scan(groupedNumberPattern) { hit, _ in
        hit.split(whereSeparator: { !$0.isNumber }).allSatisfy { $0.hasSuffix("00") } ? nil : .some(redactedPhone)
    }
    // Numbers last, on a copy where look-alikes next to digits read as digits. Each swap is one UTF-16 unit
    // for one, so ranges found on the copy fit the text.
    var probe = units
    let now = String(decoding: units, as: UTF16.self)
    lookAlikePattern.enumerateMatches(in: now, options: [.reportCompletion], range: NSRange(location: 0, length: (now as NSString).length)) { m, flags, _ in
        if flags.contains(.internalError) { failed = true }
        guard let m else { return }
        for i in m.range.location..<(m.range.location + m.range.length) {
            switch units[i] {
            case 0x4F, 0x6F: probe[i] = 0x30
            case 0x49, 0x6C: probe[i] = 0x31
            default: probe[i] = 0x2D
            }
        }
    }
    scan(numberClusterPattern, on: probe) { hit, _ in
        hit.filter(\.isNumber).count >= 7 && !numberIsEveryday(hit) ? .some(redactedPhone) : nil
    }
    if failed { return uncheckedText }
    let original = s as NSString
    guard !hits.isEmpty else { return s }
    var out = ""
    var pos = 0
    for h in hits.sorted(by: { $0.range.location < $1.range.location }) {
        let start = from[h.range.location], end = to[h.range.location + h.range.length - 1]
        guard start >= pos else { continue }
        out += original.substring(with: NSRange(location: pos, length: start - pos))
        out += h.with ?? original.substring(with: NSRange(location: start, length: end - start))
        pos = end
    }
    out += original.substring(from: pos)
    return out
}

// MARK: - The second look

// None of these may sit inside a longer dotted or slashed number (06.12.34.56.78, 0471/12.34.56): no digit
// and dot, slash or colon right before, none and a digit right after. A dash between two is a range.
private let checkTimes = [
    #"(?<!\d)(?<!\d[.:/])([01]?\d|2[0-3])[.:][0-5]\d(?!\d|:)(?![./]\d)"#,              // 18:30, 18.30
    #"(?<!\d)(?<!\d[.:/])\d{1,2}:[0-5]\d(?:\.\d{1,2}|:[0-5]\d)(?!\d)(?![./:]\d)"#,    // 1:02.45, 1:05:30
    #"(?<!\d)(?<!\d[.:/-])\d{1,2}-\d{1,2}(?!\d)(?![-./:]\d)"#,                       // a score, not a run of pairs
    #"(?<!\d)([01]?\d|2[0-3])h[0-5]\d(?!\d)"#,                                         // 14h30
].map { try! NSRegularExpression(pattern: $0) }
// Dates, each checked for a real month and day before it's set aside.
private let checkDates: [(NSRegularExpression, (Int, Int, Int) -> Bool)] = [
    (#"(?<!\d)(?<!\d[.:/])(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:/\d{1,2}(?!\d))?(?!\d)(?![./]\d)"#, { y, m, d in isYMD(y, m, d) }),  // 2026-11-21/23
    // Dates written with a dot and a space: 27. 11. 2026 (Czech, Slovak), 2026. 11. 27 (Korean). Not when more
    // digits follow (06. 12. 34. 56. 78).
    (#"(?<![\d.])(\d{1,2})\.\s(\d{1,2})\.(?:\s((?:19|20)\d\d))?(?!\d)(?!\s?\d)"#, { d, m, _ in (1...31).contains(d) && (1...12).contains(m) }),
    (#"(?<![\d.])((?:19|20)\d\d)\.\s?(\d{1,2})\.\s?(\d{1,2})(?!\d)(?:(?!\.?\s?\d)|(?=\.?\s?(?:19|20)\d\d\.\s))"#, { y, m, d in isYMD(y, m, d) }),
    (#"(?<![\d/.])(?<!\d[.:/]\s?)(\d{1,2})[/.](\d{1,2})(?:[/.](\d{4}|\d{2}))?(?![\d/])(?![./]\d)"#, { a, b, y in isDayMonth(a, b) && isYear(y) }),
    (#"(?<![\d-])(\d{1,2})-(\d{1,2})-((?:19|20|25|26)\d\d)(?!\d)(?![./]\d)"#, { a, b, _ in isDayMonth(a, b) }),
].map { (try! NSRegularExpression(pattern: $0.0), $0.1) }
private let checkSeason = try! NSRegularExpression(pattern: #"(?<!\d)(?:19|20)\d\d\s*[-/]?\s*(?:(?:19|20)\d\d|\d\d)(?!\d)"#)
// Its own word lists for "at" and "dot", and any ending of 2 or more letters that isn't a word in a script
// written without spaces.
private let checkAtBracketed = #"[(\[{<]\s?(?:at|a|@|arroba|arobase|kukac|zavinac|zavináč|malpa|małpa|chiocciola|klammeraffe|ät|собака)\s?[)\]}>]"#
private let checkDot = #"(?:\.(?=\S)|\s+\.\s*|\s*[(\[{<]\s?(?:\.|dot|punktum|punkt|punto|punct|punt|point|pont|ponto|tečka|tecka|točka|tocka|bodka|kropka|nokta|titik|точка|piste)\s?[)\]}>]|\s+(?:dot|punktum|punkt|punto|punct|punt|point|ponto|kropka|tečka|točka|bodka|nokta|titik|точка)\s+)"#
// Real endings that aren't words, for the shapes ordinary text also takes: a handle ("@pat.lee") and a bare " at "
// with a dot word ("at this point we").
private let checkWordlessEnd = #"(?:com|net|org|edu|gov|io|uk|ca|au|nz|ie|de|fr|es|nl|ch|se|dk|fi|pl|pt|cz|sk|hu|ro|eu|ru|jp|cn|kr|br|mx|info|biz)(?![\p{L}\p{N}])"#
private let checkEnd = #"[\p{Latin}\p{Cyrillic}\p{Greek}\p{Devanagari}\p{Arabic}\p{Hebrew}][[\p{L}\p{M}]--[\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}\p{Thai}]]+(?![\p{Latin}\p{Cyrillic}\p{Greek}\p{N}])"#
private let checkEmails = [
    // An @ right after a name, or with a space after it, or a bracketed "at": any ending.
    #"(?:(?<=[\p{L}\p{M}\p{N}._%+'’-])(?:@|%40)\s*|(?:@|%40)\s+|"# + checkAtBracketed + #"\s*)[\p{L}\p{M}\p{N}._%+-]+"# + checkDot + #"\s*"# + checkEnd,
    // An @ starting a word is a handle unless it ends like an address.
    #"(?:@|%40)[\p{L}\p{M}\p{N}._%+-]+"# + checkDot + checkWordlessEnd,
    #"\s+(?:at|arroba|arobase|kukac)\s+[\p{L}\p{M}\p{N}._-]+\s+(?:dot|punkt|punto|point|ponto|punt|punct|bodka|nokta|titik)\s+"# + checkWordlessEnd,
    // A mail provider with no ending, even with Korean, Chinese, Japanese or Thai right after it.
    #"[\p{L}\p{M}\p{N}._%+-](?:@|%40)\s*(?:gmail|googlemail|yahoo|hotmail|outlook|icloud|aol|qq|163|126|sina|naver|daum|hanmail|yandex|gmx|protonmail|seznam)(?![\p{Latin}\p{N}])"#,
].map { try! NSRegularExpression(pattern: $0, options: [.caseInsensitive]) }
// "and" and "or" in several languages; the one-letter ones only in lowercase, so "617 O 555 O 0142" isn't a list.
private let checkListBreak = try! NSRegularExpression(pattern: #",\s|;\s|\s(?i:or|and|y|e|et|und|oder|en|og|och|ou|lub|nebo|или|και)\s|\s(?-i:a|i|и|u|à|o|і|й|ή|و)\s"#)
// Sizes: two numbers joined by x (1920x1080, 3024x4032), or three with a unit after them (1600 x 800 x 750 mm).
private let checkSizes = [
    #"(?<![\d.])(?<!\d\s?[x×X]\s?)\d{2,5}\s?[x×X]\s?\d{2,5}(?![\d.])(?!\s?[x×X]\s?\d)"#,
    #"(?<![\d.])\d{1,5}\s?[x×X]\s?\d{1,5}\s?[x×X]\s?\d{1,5}\s?(?:mm|cm|m|in|ft|px)(?!\p{L})"#,
].map { try! NSRegularExpression(pattern: $0) }
private let checkDateList = try! NSRegularExpression(pattern: #"(?<![\d.])(?:\d{1,2}\.\s\d{1,2}\.(?:\s|$))+"#)
private let checkDatePair = try! NSRegularExpression(pattern: #"(\d{1,2})\.\s(\d{1,2})\."#)
// A hex id (a commit, a document link), 12 or more hex characters with letters among them, isn't a number.
private let hexID = try! NSRegularExpression(pattern: #"(?<![\p{L}\p{N}])(?=[0-9a-f]*[a-f][0-9a-f]*[a-f][0-9a-f]*[a-f])[0-9a-f]{12,}(?![\p{L}\p{N}])"#, options: [.caseInsensitive])

/// Its own normalization, not the redactor's: every digit-like character a digit (any script, superscripts,
/// Chinese numerals), full-width forms plain, every dash and the Korean ㅡ a hyphen, combining marks gone, and a
/// look-alike letter beside a digit a digit.
private func checkNormalized(_ s: String) -> String {
    var out = String.UnicodeScalarView()
    for ch in s {
        let u = ch.unicodeScalars.first!
        let p = u.properties
        if p.numericType != nil, let v = p.numericValue, v >= 0, v <= 9, v == v.rounded() { out.append(Unicode.Scalar(UInt8(48 + Int(v)))); continue }
        if (0xFF01...0xFF5E).contains(u.value) { out.append(Unicode.Scalar(u.value - 0xFEE0)!); continue }
        if p.generalCategory == .dashPunctuation || u.value == 0x2212 || u.value == 0x3161 { out.append("-"); continue }
        for v in ch.unicodeScalars where v.properties.generalCategory != .nonspacingMark && v.properties.generalCategory != .enclosingMark {
            out.append(v)
        }
    }
    var chars = Array(String(out))
    // A run of look-alikes touching a digit, with no other letter on either side, reads as digits (555-OO42);
    // "School2026" and "Hello2026" don't.
    func digit(_ i: Int) -> Bool { i >= 0 && i < chars.count && chars[i].isASCII && chars[i].isNumber }
    func notLetter(_ i: Int) -> Bool { i < 0 || i >= chars.count || !chars[i].isLetter }
    var i = 0
    while i < chars.count {
        guard "OolI".contains(chars[i]) else { i += 1; continue }
        var j = i
        while j < chars.count && "OolI".contains(chars[j]) { j += 1 }
        if notLetter(i - 1) && notLetter(j) && (digit(i - 1) || digit(j)) { for k in i..<j { chars[k] = "0" } }
        i = j
    }
    return String(chars)
}

/// Built apart from `redactContacts`, on purpose, so the two rarely miss the same thing. True if the text still
/// has an email address, a word with 7 or more digits in it with at most one letter between them
/// (617x555x0142), or 10 or more digits within 24 characters that no two letters in a row (or a Chinese or
/// Japanese letter) separate ("617 x 555 x 0142"), once times, real dates, scores, seasons, hex ids and runs of
/// consecutive numbers are set aside. List items (after ", ", "; ", " or ", " and ") are looked at one by one.
func stillLooksLikeContact(_ s: String) -> Bool {
    let lower = s.lowercased()
    let lr = NSRange(location: 0, length: (lower as NSString).length)
    if checkEmails.contains(where: { $0.firstMatch(in: lower, range: lr) != nil }) { return true }
    var text = checkNormalized(s)
    func blank(_ r: NSRange) { text = (text as NSString).replacingCharacters(in: r, with: String(repeating: " ", count: r.length)) }
    for m in hexID.matches(in: text, range: NSRange(location: 0, length: (text as NSString).length)).reversed() { blank(m.range) }
    for re in checkSizes {
        for m in re.matches(in: text, range: NSRange(location: 0, length: (text as NSString).length)).reversed() { blank(m.range) }
    }
    // A list of dates written with a dot and a space (21. 11. 28. 11. 5. 12.), if every one is a real date.
    for m in checkDateList.matches(in: text, range: NSRange(location: 0, length: (text as NSString).length)).reversed() {
        let run = (text as NSString).substring(with: m.range)
        let pairs = checkDatePair.matches(in: run, range: NSRange(location: 0, length: (run as NSString).length))
        if !pairs.isEmpty && pairs.allSatisfy({ p in
            let d = Int((run as NSString).substring(with: p.range(at: 1))) ?? 0, mo = Int((run as NSString).substring(with: p.range(at: 2))) ?? 0
            return (1...31).contains(d) && (1...12).contains(mo)
        }) { blank(m.range) }
    }
    for re in checkTimes {
        for m in re.matches(in: text, range: NSRange(location: 0, length: (text as NSString).length)).reversed() { blank(m.range) }
    }
    for (re, ok) in checkDates {
        let ns = text as NSString
        for m in re.matches(in: text, range: NSRange(location: 0, length: ns.length)).reversed() {
            func g(_ i: Int) -> Int { i >= m.numberOfRanges || m.range(at: i).location == NSNotFound ? 0 : Int(ns.substring(with: m.range(at: i))) ?? 0 }
            if ok(g(1), g(2), g(3)) { blank(m.range) }
        }
    }
    for m in checkSeason.matches(in: text, range: NSRange(location: 0, length: (text as NSString).length)).reversed()
    where yearsFollow((text as NSString).substring(with: m.range)) { blank(m.range) }
    let ns = text as NSString
    var items: [String] = []
    var pos = 0
    for m in checkListBreak.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
        items.append(ns.substring(with: NSRange(location: pos, length: m.range.location - pos)))
        pos = m.range.location + m.range.length
    }
    items.append(ns.substring(from: pos))
    func isDigit(_ c: Character) -> Bool { c.isASCII && c.isNumber }
    for item in items {
        // Words: split at spaces and at Chinese or Japanese letters, which have no spaces between words.
        // Each such letter stays as a word of its own, so it still breaks the 24-character count below. Korean
        // syllables do the same (2026년 11월 27일).
        var words: [[Character]] = [[]]
        for c in item {
            if c.isWhitespace {
                if !words[words.count - 1].isEmpty { words.append([]) }
            } else if barrierLetter(c) {
                if !words[words.count - 1].isEmpty { words.append([]) }
                words[words.count - 1].append(c)
                words.append([])
            } else { words[words.count - 1].append(c) }
        }
        // Runs of consecutive numbers, within a word (1042-1043) or across words (rooms 2104 2105 2106).
        var kept: [[Character]] = words.filter { !$0.isEmpty }
        for (k, w) in kept.enumerated() {
            let parts = String(w).split(whereSeparator: { !isDigit($0) })
            let runs = parts.compactMap { Int(String($0.prefix(9))) }
            if runs.count >= 2, !parts.contains(where: { $0.count > 1 && $0.hasPrefix("0") }),
               zip(runs, runs.dropFirst()).allSatisfy({ $1 == $0 + 1 }) { kept[k] = [] }
        }
        var i = 0
        while i < kept.count {
            var j = i
            func plain(_ w: [Character]) -> Int? { w.count > 1 && w.first == "0" ? nil : Int(String(w)) }
            while j + 1 < kept.count, let a = plain(kept[j]), let b = plain(kept[j + 1]), b == a + 1 { j += 1 }
            if j > i { for k in i...j { kept[k] = [] } }
            i = j + 1
        }
        for w in kept {
            // Digits in one word count together unless two or more letters stand between them.
            var count = 0, letters = 0
            for c in w {
                if isDigit(c) { if letters >= 2 { count = 0 }; letters = 0; count += 1; if count >= 7 { return true } }
                else if c.isLetter { letters += 1 }
            }
        }
        // 10 or more digits within 24 characters. Two letters in a row, or a Chinese or Japanese letter, break
        // the count; one letter alone doesn't ("617 x 555 x 0142").
        var stretch: [Character] = []
        var stretches: [[Character]] = []
        let flat = Array(kept.map { String($0) }.filter { !$0.isEmpty }.joined(separator: " "))
        var k = 0
        // A letter alone glues only between groups of 3 or more digits, written the same way on both sides
        // (617x555x0142, 617 x 555 x 0142), not a unit or a count (4x8, 500g 200g, Q4 2025).
        func groupLeft(_ at: Int) -> (Int, Bool) {
            var i = at - 1, spaced = false
            if i >= 0 && flat[i] == " " { spaced = true; i -= 1 }
            var n = 0
            while i >= 0 && isDigit(flat[i]) { n += 1; i -= 1 }
            return (n, spaced)
        }
        func groupRight(_ at: Int) -> (Int, Bool) {
            var i = at + 1, spaced = false
            if i < flat.count && flat[i] == " " { spaced = true; i += 1 }
            var n = 0
            while i < flat.count && isDigit(flat[i]) { n += 1; i += 1 }
            return (n, spaced)
        }
        func lone(_ at: Int) -> Bool { at < flat.count && flat[at].isLetter && !(at + 1 < flat.count && flat[at + 1].isLetter) }
        // Follows number, letter, number, letter... to the right: a run that ends with a letter labels its numbers.
        func labelsEveryNumber(_ at: Int) -> Bool {
            var p = at
            while true {
                var i = p + 1
                if i < flat.count && flat[i] == " " { i += 1 }
                var n = 0
                while i < flat.count && isDigit(flat[i]) { n += 1; i += 1 }
                if n == 0 { return true }
                if i < flat.count && flat[i] == " " { i += 1 }
                guard lone(i) else { return false }
                p = i
            }
        }
        while k < flat.count {
            let c = flat[k]
            if c.isLetter {
                let pair = k + 1 < flat.count && flat[k + 1].isLetter
                let (l, ls) = groupLeft(k), (r, rs) = groupRight(k)
                if pair || barrierLetter(c) || !(l >= 3 && r >= 3 && ls == rs) || labelsEveryNumber(k) {
                    stretches.append(stretch); stretch = []
                    while k < flat.count && flat[k].isLetter { k += 1 }
                    continue
                }
            }
            stretch.append(c)
            k += 1
        }
        stretches.append(stretch)
        for st in stretches {
            let d = st.map(isDigit)
            var count = 0
            for k in d.indices {
                if d[k] { count += 1 }
                if k >= 24, d[k - 24] { count -= 1 }
                if count >= 10 { return true }
            }
        }
    }
    return false
}

/// Double quotes of every kind as single ones, so a quote can't seem to end early.
func straightened(_ s: String) -> String {
    String(s.map { "\"“”„‟〝〞〟＂″ʺ״❝❞«»".contains($0) ? "'" : $0 })
}

/// A letter the second look treats as a word of its own: Chinese, Japanese, Thai and the like, and Korean.
private func barrierLetter(_ c: Character) -> Bool {
    guard c.isLetter, let v = c.unicodeScalars.first?.value else { return false }
    return writtenWithoutSpaces(c) || (0xAC00...0xD7A3).contains(v) || (0x1100...0x11FF).contains(v) || (0x3131...0x318E).contains(v)
}

/// Words, lowercased: runs of letters and digits. Letters of scripts written without spaces (Chinese, Japanese,
/// Thai, Lao, Khmer, Burmese) count one per word, or a whole clause would count as one; their digits stay
/// together, so a number is still one word.
func tokens(_ s: String) -> [String] {
    var out: [String] = []
    var cur = ""
    for ch in s.lowercased() {
        if ch.isLetter || ch.isNumber {
            if ch.isLetter && writtenWithoutSpaces(ch) {
                if !cur.isEmpty { out.append(cur); cur = "" }
                out.append(String(ch))
            } else { cur.append(ch) }
        } else if !cur.isEmpty { out.append(cur); cur = "" }
    }
    if !cur.isEmpty { out.append(cur) }
    return out
}

private func writtenWithoutSpaces(_ ch: Character) -> Bool {
    guard let v = ch.unicodeScalars.first?.value else { return false }
    let ranges: [ClosedRange<UInt32>] = [0x0E00...0x0EFF, 0x1000...0x109F, 0x1780...0x17FF, 0x3040...0x30FF, 0x31F0...0x31FF,
                                         0x3400...0x4DBF, 0x4E00...0x9FFF, 0xF900...0xFAFF, 0xFF66...0xFF9F, 0x20000...0x3FFFF]
    return ranges.contains { $0.contains(v) }
}

/// How chat names are compared: capitals and spacing don't count (an iPhone capitalized "imsg test" when a
/// group was renamed back, live 2026-11-27). The members check still has to pass.
func nameKey(_ s: String) -> String { s.lowercased().split(whereSeparator: \.isWhitespace).joined(separator: " ") }

/// Messages this short are quoted as written instead of summarized: 12 words or fewer, and 80 characters or
/// fewer, so a long run with no spaces (a CamelCase blob) doesn't pass for short.
let shortWords = 12
let shortChars = 80
func isShort(_ text: String) -> Bool { text.count <= shortChars && tokens(text).count <= shortWords }

/// Facts are cut at this many characters (40 cut "bus leaves Westfield rink lot at..." before its time), and a
/// record's facts together keep at most `factTotalChars`.
let factChars = 80
let factTotalChars = 160

/// True if the text names a day or a date at all (see `deadlineFits`). English only, plus dates in digits.
func namesADay(_ text: String) -> Bool {
    !writtenDates(text).isEmpty || !weekdaysNamed(text).isEmpty || !relativeDays(text).isEmpty || !monthsNamed(text).isEmpty
        || namesASpan(text)
}

/// The weekdays a text names, as Calendar weekday numbers (Sunday 1 to Saturday 7). "Sat", "Sun", "Mon" and
/// "Wed" count only written that way, with a capital: "SAT registration", "the sun", "c'mon" aren't days.
func weekdaysNamed(_ text: String) -> Set<Int> {
    let days: [String: Int] = [
        "sunday": 1, "monday": 2, "tue": 3, "tues": 3, "tuesday": 3, "weds": 4, "wednesday": 4, "thu": 5, "thur": 5,
        "thurs": 5, "thursday": 5, "fri": 6, "friday": 6, "saturday": 7,
    ]
    let capitalOnly: [String: Int] = ["Sun": 1, "Mon": 2, "Wed": 4, "Sat": 7]
    var out = Set<Int>()
    for w in text.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init) {
        if let d = days[w.lowercased()] ?? capitalOnly[w] { out.insert(d) }
    }
    return out
}

/// Days counted from the day the message was sent: 0 for today or tonight, 1 for tomorrow.
func relativeDays(_ text: String) -> Set<Int> {
    let words = Set(tokens(text))
    var out = Set<Int>()
    if !words.isDisjoint(with: ["today", "tonight", "tonite"]) { out.insert(0) }
    if !words.isDisjoint(with: ["tomorrow", "tmrw", "tmw", "tmr", "tomorow"]) { out.insert(1) }
    return out
}

private let monthWords = "january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec"

/// The month a whole month word stands for. "May", "Mar" and "March" count only with a capital ("you may like
/// it", "we march at noon").
private func monthNumber(_ w: String) -> Int? {
    if ["may", "mar", "march"].contains(w.lowercased()) && w.first?.isUppercase != true { return nil }
    let i = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].firstIndex(of: String(w.lowercased().prefix(3)))
    return i.map { $0 + 1 }
}

private let monthWordPattern = try! NSRegularExpression(pattern: "\\b(?:\(monthWords))\\b", options: [.caseInsensitive])

/// The months a text names by a whole word.
func monthsNamed(_ text: String) -> Set<Int> {
    let ns = text as NSString
    return Set(monthWordPattern.matches(in: text, range: NSRange(location: 0, length: ns.length)).compactMap { monthNumber(ns.substring(with: $0.range)) })
}

private let spanPattern = try! NSRegularExpression(pattern: #"\b(\d+|a|one|two|three|four|five|six|seven|eight|nine|ten)\s+(days?|weeks?|months?)\b|\b(?:next|this|coming)\s+(week|weekend|month)\b|\b(weekend)\b|\b(eod|eow|eom)\b|\bend of (?:the )?(day|week|month)\b"#, options: [.caseInsensitive])

/// How far ahead, in days, the spans a text names reach: "in 3 days" 4, "next week" 14, "this weekend" 9, "end
/// of the month" 31. Nil when it names none.
func spanReach(_ text: String) -> Int? {
    let ns = text as NSString
    let numbers = ["a": 1, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10]
    var reach: Int?
    for m in spanPattern.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
        func g(_ i: Int) -> String? { m.range(at: i).location == NSNotFound ? nil : ns.substring(with: m.range(at: i)).lowercased() }
        var days: Int
        if let n = g(1), let unit = g(2) {
            let k = min(Int(n) ?? numbers[n] ?? 1, 400)
            days = unit.hasPrefix("day") ? k + 1 : unit.hasPrefix("week") ? 7 * k + 3 : 31 * k + 7
        } else if let unit = g(3) {
            days = unit == "week" ? 14 : unit == "weekend" ? 9 : 62
        } else if g(4) != nil {
            days = 9
        } else if let e = g(5) {
            days = e == "eod" ? 1 : e == "eow" ? 7 : 31
        } else {
            days = g(6) == "day" ? 1 : g(6) == "week" ? 7 : 31
        }
        reach = max(reach ?? 0, days)
    }
    return reach
}

/// A span rather than a day: "in 3 days", "next week", "this weekend", "end of the month".
func namesASpan(_ text: String) -> Bool { spanReach(text) != nil }

/// A date written in a message. Month and year are nil when the text doesn't give them ("the 25th").
struct WrittenDate: Equatable {
    let year: Int?
    let month: Int?
    let day: Int
}

private let writtenDatePatterns: [(NSRegularExpression, String)] = [
    (#"(?<![\d/.-])(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d|[/.-]\d)"#, "ymd"),
    (#"(?<![\d/])(\d{1,2})/(\d{1,2})(?:/(\d{4}|\d{2}))?(?!\d|/\d)"#, "slash"),
    (#"(?<![\d.$€£¥])(\d{2})\.(\d{2})(?:\.(\d{4}|\d{2}))?(?!\d|\.\d)"#, "dm"),
    (#"(?<![\d.$€£¥])(\d{1,2})\.(\d{1,2})\.(?!\d)"#, "dm"),                       // German: bis 5.12.
    ("\\b(" + monthWords + ")\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4}))?", "md-name"),
    ("\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(" + monthWords + ")\\b", "dm-name"),
    (#"\bthe\s+(\d{1,2})(?:st|nd|rd|th)\b"#, "ordinal"),
    (#"(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号號]"#, "cjk"),
].map { (try! NSRegularExpression(pattern: $0.0, options: [.caseInsensitive]), $0.1) }

/// Dates written in the text: 2026-11-25, 11/25 (or 25/11), 25.11, Nov 25, 25 November, the 25th, 11月25日.
func writtenDates(_ raw: String) -> [WrittenDate] {
    let text = String(String.UnicodeScalarView(asciiDigits(raw).unicodeScalars.map {
        (0xFF01...0xFF5E).contains($0.value) ? Unicode.Scalar($0.value - 0xFEE0)! : $0 }))
    let ns = text as NSString
    var out: [WrittenDate] = []
    func num(_ m: NSTextCheckingResult, _ i: Int) -> Int? {
        guard i < m.numberOfRanges else { return nil }
        let r = m.range(at: i)
        return r.location == NSNotFound ? nil : Int(ns.substring(with: r))
    }
    func add(_ y: Int?, _ mo: Int?, _ d: Int?) {
        guard let d, (1...31).contains(d), mo.map({ (1...12).contains($0) }) ?? true else { return }
        out.append(WrittenDate(year: y.map { $0 < 100 ? 2000 + $0 : $0 }, month: mo, day: d))
    }
    for (re, form) in writtenDatePatterns {
        for m in re.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            switch form {
            case "ymd": add(num(m, 1), num(m, 2), num(m, 3))
            case "slash": add(num(m, 3), num(m, 1), num(m, 2)); add(num(m, 3), num(m, 2), num(m, 1))
            case "dm": add(num(m, 3), num(m, 2), num(m, 1))
            case "md-name":
                if let mo = monthNumber(ns.substring(with: m.range(at: 1))) { add(num(m, 3), mo, num(m, 2)) }
            case "dm-name":
                if let mo = monthNumber(ns.substring(with: m.range(at: 2))) { add(nil, mo, num(m, 1)) }
            case "cjk": add(num(m, 1), num(m, 2), num(m, 3))
            default: add(nil, nil, num(m, 1))
            }
        }
    }
    return out
}

/// Whether a deadline the model gave is one the message itself supports. It has to fall between two days
/// before the message and six months after, and on a day the message gives: one of its written dates; a
/// weekday it names, within the coming week, or two after "next" ("before Friday" allows Thursday; the real
/// model once gave "Friday" a Wednesday's date); today, tonight or tomorrow; or a month it names. A message
/// that gives none of those must still name a span ("in 3 days", "next week", "this weekend"): the model
/// otherwise takes a day from the dates line, and the deadline must fall within it.
func deadlineFits(_ day: Date, text: String, sent: Date) -> Bool {
    let cal = Calendar(identifier: .gregorian)
    guard let ahead = cal.dateComponents([.day], from: cal.startOfDay(for: sent), to: cal.startOfDay(for: day)).day,
          ahead >= -2, day <= sent.addingTimeInterval(183 * 86400) else { return false }
    let c = cal.dateComponents([.year, .month, .day, .weekday], from: day)
    var gaveADay = false
    let dates = writtenDates(text)
    if !dates.isEmpty {
        gaveADay = true
        if dates.contains(where: { $0.day == c.day && ($0.month == nil || $0.month == c.month) && ($0.year == nil || $0.year == c.year) }) { return true }
    }
    let named = weekdaysNamed(text)
    if !named.isEmpty {
        gaveADay = true
        let words = Set(tokens(text))
        var allowed = named
        if words.contains("before") { for w in named { allowed.insert(w == 1 ? 7 : w - 1) } }
        if c.weekday.map(allowed.contains) == true && ahead <= (words.contains("next") ? 14 : 7) { return true }
    }
    let relative = relativeDays(text)
    if !relative.isEmpty {
        gaveADay = true
        if relative.contains(ahead) { return true }
    }
    let months = monthsNamed(text)
    if !months.isEmpty {
        gaveADay = true
        if c.month.map(months.contains) == true { return true }
    }
    // A span limits how far ahead: "in 3 days" allows 4 days, "this weekend" 9 ("What a day!" isn't a
    // deadline months away).
    guard !gaveADay, let reach = spanReach(text) else { return false }
    return ahead >= 0 && ahead <= reach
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
