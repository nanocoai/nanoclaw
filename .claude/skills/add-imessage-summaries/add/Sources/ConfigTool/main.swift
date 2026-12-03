// imsg-reader-config: the only way to change what the reader may read. Writes need root (sudo),
// so no agent or script running as you can widen its own access. Reading (status, verify, run-now)
// needs no sudo.
import Foundation

func say(_ s: String) { print(s) }
func die(_ s: String, _ code: Int32 = 1) -> Never {
    FileHandle.standardError.write(Data((s + "\n").utf8))
    exit(code)
}

let me = (CommandLine.arguments.first as NSString?)?.lastPathComponent ?? "imsg-reader-config"

#if TESTING
// Test builds keep everything in folders the tests choose and don't need root.
let env = ProcessInfo.processInfo.environment
let configDir = env["IMSG_TEST_CONFIG_DIR"] ?? { die("IMSG_TEST_CONFIG_DIR not set") }()
#else
let configDir = Consts.configDir
#endif
let configPath = configDir + "/config.json"

/// The clock for added_at, setup_since and the stale check. Test builds take it from IMSG_TEST_NOW.
func currentTime() -> Date {
    #if TESTING
    if let s = env["IMSG_TEST_NOW"], let d = isoDate(s) { return d }
    #endif
    return Date()
}

struct Account { let name: String; let home: String; let uid: uid_t }

/// The account the reader serves: the sudo caller, or the current user without sudo.
func account() -> Account {
    let name = ProcessInfo.processInfo.environment["SUDO_USER"].flatMap { $0.isEmpty ? nil : $0 }
    let pw = name.flatMap { getpwnam($0) } ?? getpwuid(getuid())
    guard let pw else { die("can't look up the user account") }
    return Account(name: String(cString: pw.pointee.pw_name), home: String(cString: pw.pointee.pw_dir), uid: pw.pointee.pw_uid)
}

func requireRoot() {
    #if !TESTING
    if geteuid() != 0 { die("This changes the reader's access, so it needs sudo:\n  sudo \(CommandLine.arguments[0]) \(CommandLine.arguments.dropFirst().joined(separator: " "))") }
    #endif
}

func stateDir(_ a: Account) -> String {
    #if TESTING
    if let s = env["IMSG_TEST_STATE"] { return s }
    #endif
    return a.home + "/" + Consts.stateRel
}

func loadConfig() -> ReaderConfig {
    guard let d = FileManager.default.contents(atPath: configPath) else {
        if access(configPath, F_OK) == 0 {
            die("Can't read \(configPath). Only root and the account the reader serves may read it.")
        }
        die("No config at \(configPath). Run install.sh first.")
    }
    do { return try decodeConfig(d) } catch { die("config.json: \(error)") }
}

/// Reads a file in the user's folder as root without trusting it: no symlink at the end, a regular file
/// (not a pipe or a device), owned by that account, and at most `maxBytes`.
func readUserFile(_ path: String, owner: uid_t, maxBytes: Int) -> Data? {
    let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var st = stat()
    guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == owner, st.st_size <= maxBytes else { return nil }
    return FileHandle(fileDescriptor: fd, closeOnDealloc: false).readData(ofLength: maxBytes)
}

/// Runs a program and returns its exit code and output.
func capture(_ path: String, _ args: [String]) -> (Int32, String) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: path)
    p.arguments = args
    let pipe = Pipe()
    p.standardOutput = pipe
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return (-1, "") }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return (p.terminationStatus, String(decoding: data, as: UTF8.self))
}

func run(_ path: String, _ args: [String], quiet: Bool = false) -> Int32 {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: path)
    p.arguments = args
    if quiet { p.standardOutput = FileHandle.nullDevice; p.standardError = FileHandle.nullDevice }
    do { try p.run() } catch { die("can't run \(path): \(error)") }
    p.waitUntilExit()
    return p.terminationStatus
}

/// Saves the config readable only by root and the reader's account: it holds members' phone numbers,
/// the names you gave them, and which agent reads which chat. Every account on a Mac is in the staff
/// group, so the file is mode 600 with one access-list entry instead of a group.
func saveConfig(_ c: ReaderConfig, quiet: Bool = false) {
    requireRoot()
    do {
        try validateConfig(c)
        let data = try encodeConfig(c)
        let tmp = configDir + "/.config.json.tmp"
        unlink(tmp)
        let fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { die("can't write \(tmp): \(String(cString: strerror(errno)))") }
        let wrote = data.withUnsafeBytes { write(fd, $0.baseAddress, data.count) }
        #if !TESTING
        guard fchown(fd, 0, 0) == 0 else { close(fd); unlink(tmp); die("can't set the config's owner") }
        #endif
        guard wrote == data.count, fchmod(fd, 0o600) == 0, fsync(fd) == 0, close(fd) == 0 else {
            unlink(tmp); die("can't write \(tmp)")
        }
        let reader = c.user ?? account().name
        guard getpwnam(reader) != nil, run("/bin/chmod", ["+a", "user:\(reader) allow read", tmp]) == 0 else {
            unlink(tmp); die("can't give \(reader) read access to \(tmp)")
        }
        guard rename(tmp, configPath) == 0 else { die("can't replace config.json: \(String(cString: strerror(errno)))") }
    } catch {
        die("Not saved: \(error)")
    }
    if !quiet { say("Saved \(configPath). The reader picks it up on its next run (within 5 minutes), or run: \(me) run-now") }
}

/// Starts a fresh run now, so a revocation takes effect at once instead of within 5 minutes. A run
/// already going is stopped first (-k): it read the old config, and a plain kickstart would do nothing
/// while it runs. Stopping it is safe: batches are written whole, and the next run repeats any lost work
/// with the same ids.
func kickRun() -> Bool {
    #if TESTING
    return false
    #else
    return run("/bin/launchctl", ["kickstart", "-k", "gui/\(account().uid)/\(Consts.label)"], quiet: true) == 0
    #endif
}

/// After a change that deletes summaries: how they get deleted. If no run could be started, the job may
/// be unloaded or disabled (which needs no sudo), so say that instead of promising 5 minutes.
func deletionNote() -> String {
    #if TESTING
    return " (within 5 minutes)."
    #else
    return kickRun() ? ", which has started now." : ". Warning: no run could be started, so the reader's job may be unloaded or disabled; check with \(me) status. The deletion happens on the reader's next run."
    #endif
}

/// Health and state files sit in the user's folder, so anything printed from them is cleaned first.
func shown(_ v: Any?) -> String {
    guard let v else { return "?" }
    return cleanText(String(describing: v), maxChars: 300, flatten: true).text
}

func ask(_ q: String, default d: String? = nil) -> String {
    print(q + (d.map { " [\($0)]" } ?? "") + ": ", terminator: "")
    guard let line = readLine() else { die("\nNo answer; nothing saved.") }
    let a = line.trimmingCharacters(in: .whitespaces)
    return a.isEmpty ? (d ?? "") : a
}

/// Asks until `problem` returns nil for the answer, so a bad answer is caught when it's typed.
func askUntil(_ q: String, default d: String? = nil, _ problem: (String) -> String?) -> String {
    while true {
        let a = ask(q, default: d)
        guard let why = problem(a) else { return a }
        say("  \(why) Try again.")
    }
}

func splitList(_ s: String) -> [String] {
    s.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
}

let args = Array(CommandLine.arguments.dropFirst())
let cmd = args.first ?? "help"

switch cmd {
case "init":
    // Used by install.sh: creates an empty config for this account, or re-saves an existing one so
    // it gets this version's permissions.
    requireRoot()
    if FileManager.default.fileExists(atPath: configPath) {
        var c = loadConfig()
        // Threads from 0.2.0 get their backfill window fixed from now on; setup with no start time is off.
        for (k, t) in c.threads where t.added_at == nil { c.threads[k]!.added_at = isoString(currentTime()) }
        if c.setup == true && c.setup_since == nil { c.setup = false }
        saveConfig(c, quiet: true)
        say("Config already exists; kept it and set its permissions.")
        exit(0)
    }
    let a = account()
    saveConfig(ReaderConfig(version: 1, user: a.name, threads: [:], agents: [:], setup: true, setup_since: isoString(currentTime()), retain_days: 30))

case "status":
    let c = loadConfig()
    let setupState: String
    if c.setupActive(now: currentTime()), let since = c.setup_since.flatMap(isoDate) {
        let until = DateFormatter.localizedString(from: since.addingTimeInterval(ReaderConfig.setupHours * 3600), dateStyle: .none, timeStyle: .short)
        setupState = "ON until \(until) (chat list is being written)"
    } else {
        setupState = c.setup == true ? "expired (turn it on again to add a thread)" : "off"
    }
    say("Account: \(c.user ?? "(any)")    setup: \(setupState)")
    say("Threads:")
    if c.threads.isEmpty { say("  (none)") }
    for (alias, t) in c.threads.sorted(by: { $0.key < $1.key }) {
        let who = c.agents.filter { $0.value.threads.contains(alias) }.keys.sorted()
        let check = t.expectations() == nil ? "  NOT CHECKABLE: remove and add it again" : ""
        say("  \(alias): \(t.guids.count) chat(s), \(t.senders?.count ?? 0) named members, hold \(t.hold) min, read by \(who.isEmpty ? "nobody" : who.joined(separator: ", "))\(check)")
    }
    say("Agents:")
    if c.agents.isEmpty { say("  (none)") }
    for (agent, ag) in c.agents.sorted(by: { $0.key < $1.key }) { say("  \(agent): \(ag.threads.isEmpty ? "(no threads)" : ag.threads.joined(separator: ", "))") }
    let hp = stateDir(account()) + "/health.json"
    if let d = FileManager.default.contents(atPath: hp), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
        say("Last run: \(shown(j["run_finished"]))  ok: \(shown(j["ok"]))  sandboxed: \(shown(j["sandboxed"]))  version: \(shown(j["version"]))")
        // The job runs every 5 minutes. A last run much older than that means it isn't running at all.
        let finished = (j["run_finished"] as? String).flatMap(isoDate)
        if let f = finished, currentTime().timeIntervalSince(f) > 15 * 60 {
            say("  STALE: the last run finished \(Int(currentTime().timeIntervalSince(f) / 60)) minutes ago, and runs should be 5 minutes apart. Check: launchctl print gui/\(account().uid)/\(Consts.label)")
        } else if finished == nil {
            say("  STALE: health.json has no finish time")
        }
        if let e = j["error"] as? String { say("  error: \(shown(e))") }
        if let ts = j["threads"] as? [String: [String: Any]] {
            for (k, v) in ts.sorted(by: { $0.key < $1.key }) {
                say("  \(shown(k)): ok \(shown(v["ok"])), chats \(shown(v["chats"])), members \(shown(v["members"])), records \(shown(v["records"] ?? 0)), held \(shown(v["held"] ?? 0))\((v["error"] as? String).map { ", error: \(shown($0))" } ?? "")")
            }
        }
    } else {
        say("Last run: none yet")
    }
    #if !TESTING
    // health.json is in the user's folder, so anything running as the user could rewrite it. launchd's own
    // view of the job can't be forged that way, and unloading or disabling the job needs no sudo.
    let uid = account().uid
    let (rc, job) = capture("/bin/launchctl", ["print", "gui/\(uid)/\(Consts.label)"])
    if rc != 0 {
        say("  NOT LOADED: the reader's job isn't running in this session. Load it with: sudo launchctl bootstrap gui/\(uid) \(Consts.plistPath)")
    } else {
        let field = { (name: String) in job.split(separator: "\n").first { $0.trimmingCharacters(in: .whitespaces).hasPrefix(name + " = ") }
            .map { String($0.split(separator: "=", maxSplits: 1)[1]).trimmingCharacters(in: .whitespaces) } }
        say("  launchd: runs \(shown(field("runs"))), last exit code \(shown(field("last exit code")))")
        if let prog = field("program"), prog != Consts.readerPath { say("  WARNING: the job runs \(shown(prog)), not \(Consts.readerPath)") }
    }
    let (_, disabled) = capture("/bin/launchctl", ["print-disabled", "gui/\(uid)"])
    if disabled.contains("\"\(Consts.label)\" => disabled") || disabled.contains("\"\(Consts.label)\" => true") {
        say("  DISABLED: the reader's job is switched off. Turn it back on with: launchctl enable gui/\(uid)/\(Consts.label)")
    }
    #endif

case "setup":
    guard args.count == 2, ["on", "off"].contains(args[1]) else { die("usage: sudo \(me) setup on|off") }
    var c = loadConfig()
    c.setup = args[1] == "on"
    c.setup_since = c.setup == true ? isoString(currentTime()) : nil
    saveConfig(c)
    if c.setup == true { say("For the next hour each run lists your chats. After the next run, pick one with: sudo \(me) add-thread") }

case "add-thread":
    requireRoot()
    var c = loadConfig()
    // A list left over from an expired setup may be stale or rewritten; only use one from the hour setup is on.
    guard c.setupActive(now: currentTime()) else {
        die("Setup isn't on (it lasts an hour after setup on). Run: sudo \(me) setup on, wait a minute for a run, then try again.")
    }
    let path = stateDir(account()) + "/setup/chats.json"
    guard let d = readUserFile(path, owner: account().uid, maxBytes: 2_000_000),
          let listing = try? JSONDecoder().decode(SetupListingFile.self, from: d) else {
        die("No chat list yet. Turn setup on (sudo \(me) setup on), wait for a run or use \(me) run-now, then try again.")
    }
    // The list sits in the user's folder, so treat it as untrusted. The reader writes at most 60 chats,
    // each number and chat once; a list that breaks that was written by something else.
    guard listing.chats.count <= 60 else {
        die("The chat list has \(listing.chats.count) entries, and the reader never writes more than 60, so something else wrote it. Nothing saved. Run: sudo \(me) setup off, then setup on, and try again.")
    }
    guard Set(listing.chats.map(\.n)).count == listing.chats.count, Set(listing.chats.map(\.guid)).count == listing.chats.count else {
        die("The chat list repeats a chat number or a chat, which the reader never does, so something else wrote it. Nothing saved. Run: sudo \(me) setup off, then setup on, and try again.")
    }
    say("Chats, most recent first (listed \(cleanText(listing.generated_at, maxChars: 30).text)):")
    // Strip control characters before printing anything from it.
    var shownChats: [Int: SetupChatFile] = [:]
    for raw in listing.chats {
        let ch = SetupChatFile(n: raw.n, guid: raw.guid, name: cleanText(raw.name, maxChars: 60, flatten: true).text, kind: cleanText(raw.kind, maxChars: 10).text,
                               service: cleanText(raw.service, maxChars: 20).text,
                               members: raw.members.map { cleanText($0, maxChars: 200, flatten: true).text }.filter { !$0.isEmpty },
                               last_active: raw.last_active.map { cleanText($0, maxChars: 30).text })
        shownChats[ch.n] = ch
        let label = ch.name.isEmpty ? "(no name) " + ch.members.prefix(3).joined(separator: ", ") + (ch.members.count > 3 ? ", ..." : "") : ch.name
        say(String(format: "%3d  %@  [%@, %d members, %@, last %@]", ch.n, label, ch.kind, ch.members.count, ch.service, String((ch.last_active ?? "?").prefix(10))))
    }
    var chosen: [SetupChatFile] = []
    _ = askUntil("Chat number(s) for this thread, comma-separated (an iMessage and an SMS copy of one chat can both go in)") { a in
        let parts = splitList(a)
        let nums = parts.compactMap { Int($0) }
        guard !parts.isEmpty, nums.count == parts.count else { return "Type chat numbers from the list, like 3 or 3,7." }
        guard Set(nums).count == nums.count, (1...4).contains(nums.count) else { return "Pick 1 to 4 different chats." }
        let picked = nums.compactMap { shownChats[$0] }
        guard picked.count == nums.count else { return "\(nums.filter { shownChats[$0] == nil }.map(String.init).joined(separator: ", ")) isn't on the list." }
        guard picked.allSatisfy({ !$0.guid.isEmpty && cleanText($0.guid, maxChars: 200).text == $0.guid }) else { return "That chat's entry is damaged; turn setup off and on again." }
        guard !picked.contains(where: { $0.members.isEmpty }) else { return "A chat with no members listed can't be checked later; pick another." }
        chosen = picked
        return nil
    }
    let alias = askUntil("Short name for the thread (\(threadNameRule)), e.g. team-chat") { a in
        if !isValidName(a) { return "'\(a)' isn't valid: use \(threadNameRule)." }
        if c.threads[a] != nil { return "A thread named \(a) already exists." }
        return nil
    }
    var senders: [String: String] = [:]
    let members = Array(Set(chosen.flatMap { $0.members })).sorted()
    say("Name the members you want agents to see by name. Press Enter to leave one as \"Unknown member\".")
    for m in members {
        let n = askUntil("  \(m)") { a in a.isEmpty ? nil : senderNameProblem(a).map { "'\(a)' can't be used: \($0)." } }
        if !n.isEmpty { senders[m] = n }
    }
    let agentList = splitList(askUntil("Agents that may read it, comma-separated (\(agentNameRule))", default: "main") { a in
        let list = splitList(a)
        if list.isEmpty { return "Name at least one agent." }
        if let bad = list.first(where: { !isValidAgentName($0) }) {
            let hint = bad.contains(" ") ? " (no spaces)" : ""
            return "'\(bad)' isn't a valid agent name\(hint): use \(agentNameRule)."
        }
        if Set(list.map { $0.lowercased() }).count != list.count { return "An agent is listed twice." }
        if let clash = list.compactMap({ ag in c.agents.keys.first { $0 != ag && $0.lowercased() == ag.lowercased() } }).first {
            return "An agent named \(clash) already exists; use that exact name."
        }
        return nil
    })
    let hold = Int(askUntil("Minutes to hold each message before summarizing (covers unsends and edits)", default: "15") { a in
        guard let n = Int(a), (0...1440).contains(n) else { return "Type a number of minutes from 0 to 1440." }
        return nil
    })!
    var expect: [String: ChatExpect] = [:]
    for ch in chosen { expect[ch.guid] = ChatExpect(name: ch.name, members: ch.members) }
    c.threads[alias] = ThreadConfig(guids: chosen.map { $0.guid }, senders: senders.isEmpty ? nil : senders, hold_minutes: hold,
                                    backfill_days: 2, expect_chats: expect, added_at: isoString(currentTime()))
    // One chat list per thread added: setup goes off with this save, and the next run deletes the list.
    c.setup = false
    c.setup_since = nil
    for ag in agentList {
        var a = c.agents[ag] ?? AgentConfig(threads: [])
        if !a.threads.contains(alias) { a.threads.append(alias) }
        c.agents[ag] = a
    }
    do { try validateConfig(c) } catch { die("Not saved: \(error)") }
    say("\nThread \(alias): \(chosen.map { $0.name.isEmpty ? "(no name)" : $0.name }.joined(separator: " + ")), \(senders.count) of \(members.count) members named, read by \(agentList.joined(separator: ", ")).")
    // Every member of every chosen chat, so a swapped entry shows up here: these are the people whose
    // messages the agents will get summaries of.
    for (i, ch) in chosen.enumerated() {
        say("  Chat \(i + 1) of \(chosen.count): \(ch.name.isEmpty ? "(no name)" : "\"\(ch.name)\""), \(ch.kind), \(ch.members.count) members:")
        for m in ch.members { say("    \(m)\(senders[m].map { "  (\($0))" } ?? "")") }
    }
    say("Check these are the people in the chat you meant. Each run refuses the thread if the chat in Messages differs much from this.")
    guard ask("Save? y/N").lowercased() == "y" else { die("Not saved.", 0) }
    saveConfig(c)
    say("Setup is off now, and the next run deletes the chat list. To add another thread: sudo \(me) setup on")

case "name":
    guard args.count == 4 else { die("usage: sudo \(me) name THREAD HANDLE NAME   (NAME \"-\" clears it)") }
    var c = loadConfig()
    guard var t = c.threads[args[1]] else { die("No thread \(args[1]).") }
    if args[3] != "-", let why = senderNameProblem(args[3]) { die("'\(args[3])' can't be used: \(why).") }
    var s = t.senders ?? [:]
    s[args[2]] = args[3] == "-" ? nil : args[3]
    t.senders = s.isEmpty ? nil : s
    c.threads[args[1]] = t
    saveConfig(c)

case "grant", "revoke":
    guard args.count == 3 else { die("usage: sudo \(me) \(cmd) AGENT THREAD") }
    var c = loadConfig()
    guard c.threads[args[2]] != nil else { die("No thread \(args[2]).") }
    guard isValidAgentName(args[1]) else { die("'\(args[1])' isn't a valid agent name: use \(agentNameRule).") }
    if cmd == "revoke" && c.agents[args[1]] == nil { die("No agent \(args[1]).") }
    var a = c.agents[args[1]] ?? AgentConfig(threads: [])
    if cmd == "grant" {
        if !a.threads.contains(args[2]) { a.threads.append(args[2]) }
    } else {
        a.threads.removeAll { $0 == args[2] }
    }
    c.agents[args[1]] = a
    saveConfig(c, quiet: cmd == "revoke")
    if cmd == "revoke" {
        say("Saved. \(args[1]) can't read \(args[2]) any more, and the summaries of it already in \(args[1])'s outbox are deleted on the reader's next run" +
            deletionNote() + " Copies the agent already made elsewhere aren't touched.")
    }

case "remove-thread":
    guard args.count == 2 else { die("usage: sudo \(me) remove-thread THREAD") }
    var c = loadConfig()
    guard c.threads[args[1]] != nil else { die("No thread \(args[1]).") }
    c.threads[args[1]] = nil
    for k in c.agents.keys { c.agents[k]!.threads.removeAll { $0 == args[1] } }
    saveConfig(c, quiet: true)
    say("Saved. The reader stops reading \(args[1]) and deletes its summaries from every outbox on its next run" + deletionNote())

case "remove-agent":
    guard args.count == 2 else { die("usage: sudo \(me) remove-agent AGENT") }
    var c = loadConfig()
    guard c.agents[args[1]] != nil else { die("No agent \(args[1]).") }
    c.agents[args[1]] = nil
    saveConfig(c, quiet: true)
    say("Saved. Its outbox is emptied on the reader's next run" + deletionNote() + " The folder stays, so a mount on it keeps working; remove the mount too if the agent is gone.")

case "verify":
    // The unified log can't be edited or deleted by programs running as you, so the reader's own lines
    // are always there. It is not proof of who wrote a line: the path it shows comes from the binary's
    // build ID, so treat any line that disagrees with the rest as a red flag.
    say("The reader's log for the last 2 hours. \"resolve\" lines name the chats each thread read, straight from chat.db:")
    _ = run("/usr/bin/log", ["show", "--last", "2h", "--style", "compact", "--predicate", "subsystem == \"\(Consts.subsystem)\""])

case "run-now":
    #if TESTING
    die("run-now isn't available in test builds")
    #else
    let a = account()
    let rc = run("/bin/launchctl", ["kickstart", "gui/\(a.uid)/\(Consts.label)"])
    if rc == 0 { say("Started, unless a run was already going. A run takes a few seconds per new message; check with: \(me) status") }
    exit(rc)
    #endif

default:
    say("""
    \(me): change what the iMessage reader may read. Changes need sudo; status, verify and run-now don't.

      status                    threads, agents and the last run
      verify                    the reader's log: which chats each thread read, and any errors
      run-now                   start a run now
      setup on|off              (sudo) write a chat list (names and member numbers, no message text) for add-thread, for an hour
      add-thread                (sudo) pick chats from that list, name the thread and its members, choose agents
      name THREAD HANDLE NAME   (sudo) name a member (NAME "-" clears it)
      grant AGENT THREAD        (sudo) let an agent read a thread
      revoke AGENT THREAD       (sudo) stop an agent reading a thread and delete what it has from it
      remove-thread THREAD      (sudo) stop reading a thread and delete its summaries everywhere
      remove-agent AGENT        (sudo) remove an agent and empty its outbox
    """)
}

struct SetupChatFile: Decodable {
    let n: Int
    let guid: String
    let name: String
    let kind: String
    let service: String
    let members: [String]
    let last_active: String?
}

struct SetupListingFile: Decodable {
    let generated_at: String
    let chats: [SetupChatFile]
}
