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

/// Starts a run now, so a revocation takes effect at once instead of within 5 minutes.
func kickRun() -> Bool {
    #if TESTING
    return false
    #else
    return run("/bin/launchctl", ["kickstart", "gui/\(account().uid)/\(Consts.label)"], quiet: true) == 0
    #endif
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
        saveConfig(loadConfig(), quiet: true)
        say("Config already exists; kept it and set its permissions.")
        exit(0)
    }
    let a = account()
    saveConfig(ReaderConfig(version: 1, user: a.name, threads: [:], agents: [:], setup: true, retain_days: 30))

case "status":
    let c = loadConfig()
    say("Account: \(c.user ?? "(any)")    setup: \(c.setup == true ? "ON (chat list is being written)" : "off")")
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
        say("Last run: \(j["run_finished"] ?? "?")  ok: \(j["ok"] ?? "?")  sandboxed: \(j["sandboxed"] ?? "?")  version: \(j["version"] ?? "?")")
        if let e = j["error"] as? String { say("  error: \(e)") }
        if let ts = j["threads"] as? [String: [String: Any]] {
            for (k, v) in ts.sorted(by: { $0.key < $1.key }) {
                say("  \(k): ok \(v["ok"] ?? "?"), chats \(v["chats"] ?? "?"), members \(v["members"] ?? "?"), records \(v["records"] ?? 0), held \(v["held"] ?? 0)\((v["error"] as? String).map { ", error: \($0)" } ?? "")")
            }
        }
    } else {
        say("Last run: none yet")
    }

case "setup":
    guard args.count == 2, ["on", "off"].contains(args[1]) else { die("usage: sudo \(me) setup on|off") }
    var c = loadConfig()
    c.setup = args[1] == "on"
    saveConfig(c)
    if c.setup == true { say("After the next run, pick a chat with: sudo \(me) add-thread") }

case "add-thread":
    requireRoot()
    var c = loadConfig()
    let path = stateDir(account()) + "/setup/chats.json"
    guard let d = FileManager.default.contents(atPath: path),
          let listing = try? JSONDecoder().decode(SetupListingFile.self, from: d) else {
        die("No chat list yet. Turn setup on (sudo \(me) setup on), wait for a run or use \(me) run-now, then try again.")
    }
    say("Chats, most recent first (listed \(cleanText(listing.generated_at, maxChars: 30).text)):")
    // The list sits in the user's folder, so treat it as untrusted: strip control characters before printing.
    var shown: [Int: SetupChatFile] = [:]
    for raw in listing.chats {
        let ch = SetupChatFile(n: raw.n, guid: raw.guid, name: cleanText(raw.name, maxChars: 60, flatten: true).text, kind: cleanText(raw.kind, maxChars: 10).text,
                               service: cleanText(raw.service, maxChars: 20).text,
                               members: raw.members.map { cleanText($0, maxChars: 200, flatten: true).text }.filter { !$0.isEmpty },
                               last_active: raw.last_active.map { cleanText($0, maxChars: 30).text })
        shown[ch.n] = ch
        let label = ch.name.isEmpty ? "(no name) " + ch.members.prefix(3).joined(separator: ", ") + (ch.members.count > 3 ? ", ..." : "") : ch.name
        say(String(format: "%3d  %@  [%@, %d members, %@, last %@]", ch.n, label, ch.kind, ch.members.count, ch.service, String((ch.last_active ?? "?").prefix(10))))
    }
    var chosen: [SetupChatFile] = []
    _ = askUntil("Chat number(s) for this thread, comma-separated (an iMessage and an SMS copy of one chat can both go in)") { a in
        let parts = splitList(a)
        let nums = parts.compactMap { Int($0) }
        guard !parts.isEmpty, nums.count == parts.count else { return "Type chat numbers from the list, like 3 or 3,7." }
        guard Set(nums).count == nums.count, (1...4).contains(nums.count) else { return "Pick 1 to 4 different chats." }
        let picked = nums.compactMap { shown[$0] }
        guard picked.count == nums.count else { return "\(nums.filter { shown[$0] == nil }.map(String.init).joined(separator: ", ")) isn't on the list." }
        guard picked.allSatisfy({ !$0.guid.isEmpty && cleanText($0.guid, maxChars: 200).text == $0.guid }) else { return "That chat's entry is damaged; turn setup off and on again." }
        guard !picked.contains(where: { $0.name.isEmpty && $0.members.isEmpty }) else { return "A chat with no name and no members can't be checked later; pick another." }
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
                                    backfill_days: 2, expect_chats: expect)
    for ag in agentList {
        var a = c.agents[ag] ?? AgentConfig(threads: [])
        if !a.threads.contains(alias) { a.threads.append(alias) }
        c.agents[ag] = a
    }
    do { try validateConfig(c) } catch { die("Not saved: \(error)") }
    say("\nThread \(alias): \(chosen.map { $0.name.isEmpty ? "(no name)" : $0.name }.joined(separator: " + ")), \(senders.count) of \(members.count) members named, read by \(agentList.joined(separator: ", ")).")
    guard ask("Save? y/N").lowercased() == "y" else { die("Not saved.", 0) }
    saveConfig(c)
    say("Setup is still on. When you're done adding threads: sudo \(me) setup off")
    say("The reader checks each chat's name and members against chat.db on every run and refuses the thread if any chat doesn't match.")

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
            (kickRun() ? ", which has started." : " (within 5 minutes)."))
    }

case "remove-thread":
    guard args.count == 2 else { die("usage: sudo \(me) remove-thread THREAD") }
    var c = loadConfig()
    guard c.threads[args[1]] != nil else { die("No thread \(args[1]).") }
    c.threads[args[1]] = nil
    for k in c.agents.keys { c.agents[k]!.threads.removeAll { $0 == args[1] } }
    saveConfig(c, quiet: true)
    say("Saved. The reader stops reading \(args[1]) and deletes its summaries from every outbox on its next run" +
        (kickRun() ? ", which has started." : " (within 5 minutes)."))

case "remove-agent":
    guard args.count == 2 else { die("usage: sudo \(me) remove-agent AGENT") }
    var c = loadConfig()
    guard c.agents[args[1]] != nil else { die("No agent \(args[1]).") }
    c.agents[args[1]] = nil
    saveConfig(c, quiet: true)
    say("Saved. On the reader's next run\(kickRun() ? " (started now)" : " (within 5 minutes)") its outbox is emptied. The folder stays, so a mount on it keeps working; remove the mount too if the agent is gone.")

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
    if rc == 0 { say("Started. Check in a minute with: \(me) status") }
    exit(rc)
    #endif

default:
    say("""
    \(me): change what the iMessage reader may read. Changes need sudo; status, verify and run-now don't.

      status                    threads, agents and the last run
      verify                    the reader's log: which chats each thread read, and any errors
      run-now                   start a run now
      setup on|off              (sudo) write a chat list (names and member numbers, no message text) for add-thread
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
