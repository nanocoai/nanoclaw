// The reader sandboxes itself before it reads anything. In the home folder it can then read only
// ~/Library/Messages, its state folder and its config, and it can't read any other account's folder,
// /Users/Shared or a disk under /Volumes. System locations such as /System and /Library stay readable,
// because the on-device model needs them. The process can't use the network or start other programs,
// and it can write only to its own state folder (and the system temp folder the model uses).
// Later rules win, so the allow lines below re-open only the paths the reader needs.
import Foundation

let sandboxProfile = """
(version 1)
(allow default)
(deny network*)
(deny process-fork)
(deny process-exec*)
(deny file-write*)
(allow file-write* (subpath (param "STATE")))
(allow file-write* (subpath "/private/var/folders"))
(allow file-write-data (literal "/dev/null"))
(deny file-read* (subpath "/Users"))
(deny file-read* (subpath "/Volumes"))
(deny file-read* (subpath (param "HOME")))
(allow file-read-metadata (literal "/Users"))
(allow file-read-metadata (literal (param "HOME")))
(allow file-read-metadata (literal (param "ACCOUNT_HOME")))
(allow file-read* (subpath (string-append (param "HOME") "/Library/Messages")))
(allow file-read* (subpath (param "STATE")))
(allow file-read* (literal (param "CONFIG")))
(allow file-read* (subpath (param "EXE_DIR")))
"""

private typealias SandboxInit = @convention(c) (
    UnsafePointer<CChar>, UInt64, UnsafePointer<UnsafePointer<CChar>?>, UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>
) -> Int32

func applySandbox(home: String, state: String, config: String) throws {
    // RTLD_DEFAULT is (void *)-2 on Darwin.
    guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "sandbox_init_with_parameters") else {
        throw Failure("sandbox: sandbox_init_with_parameters isn't available")
    }
    let fn = unsafeBitCast(sym, to: SandboxInit.self)
    // The on-device model reports modelNotReady unless it can look up the account's home folder itself
    // (metadata only). That's HOME in a release build; tests point HOME at a fake one, so it's passed apart.
    // It also crashes unless it can read the program's own folder (the main bundle): /usr/local/libexec
    // once installed, the build folder in tests.
    guard let exe = ownExecutablePath() else { throw Failure("sandbox: can't find own executable path") }
    let exeDir = (exe as NSString).deletingLastPathComponent
    let params = ["HOME", home, "ACCOUNT_HOME", homeDirectory(), "STATE", state, "CONFIG", config, "EXE_DIR", exeDir]
    let cstrs: [UnsafeMutablePointer<CChar>?] = params.map { strdup($0) }
    defer { cstrs.forEach { free($0) } }
    let ptrs: [UnsafePointer<CChar>?] = cstrs.map { $0.map { UnsafePointer($0) } } + [nil]
    var err: UnsafeMutablePointer<CChar>? = nil
    let rc = ptrs.withUnsafeBufferPointer { fn(sandboxProfile, 0, $0.baseAddress!, &err) }
    if rc != 0 {
        let msg = err.map { String(cString: $0) } ?? "rc \(rc)"
        throw Failure("sandbox failed: \(msg)")
    }
}

private func readBlocked(_ path: String) -> Bool {
    let fd = open(path, O_RDONLY | O_DIRECTORY)
    let blocked = fd < 0 && (errno == EPERM || errno == EACCES)
    if fd >= 0 { close(fd) }
    return blocked
}

/// True only if the network, the home folder, /Users and /Volumes are all blocked for this process.
func sandboxIsActive(home: String) -> Bool {
    var netBlocked = false
    let s = socket(AF_INET, SOCK_STREAM, 0)
    if s < 0 {
        netBlocked = errno == EPERM || errno == EACCES
    } else {
        var a = sockaddr_in()
        a.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        a.sin_family = sa_family_t(AF_INET)
        a.sin_port = in_port_t(9).bigEndian
        a.sin_addr.s_addr = inet_addr("127.0.0.1")
        let rc = withUnsafePointer(to: &a) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(s, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        netBlocked = rc != 0 && (errno == EPERM || errno == EACCES)
        close(s)
    }
    return netBlocked && readBlocked(home) && readBlocked("/Users") && readBlocked("/Volumes")
}

/// An access-list entry that lets someone change the file, beyond what its mode bits say.
private func aclAllowsWrite(_ path: String) -> Bool {
    guard let acl = acl_get_link_np(path, ACL_TYPE_EXTENDED) else { return false }
    defer { acl_free(UnsafeMutableRawPointer(acl)) }
    let writes: [acl_perm_t] = [ACL_WRITE_DATA, ACL_APPEND_DATA, ACL_WRITE_ATTRIBUTES, ACL_WRITE_EXTATTRIBUTES,
                                ACL_WRITE_SECURITY, ACL_CHANGE_OWNER, ACL_DELETE, ACL_DELETE_CHILD]
    var entry: acl_entry_t? = nil
    var which = ACL_FIRST_ENTRY.rawValue
    while acl_get_entry(acl, which, &entry) == 0, let e = entry {
        which = ACL_NEXT_ENTRY.rawValue
        var tag = acl_tag_t(rawValue: 0)
        guard acl_get_tag_type(e, &tag) == 0, tag == ACL_EXTENDED_ALLOW else { continue }
        var perms: acl_permset_t? = nil
        guard acl_get_permset(e, &perms) == 0, let ps = perms else { return true }
        if writes.contains(where: { acl_get_perm_np(ps, $0) == 1 }) { return true }
    }
    return false
}

/// The accounts a file's access list lets read it. Anyone can read a file's access list, so another
/// account's run can tell the config isn't for it without being able to read the config.
func readersAllowedByACL(_ path: String) -> [String] {
    guard let acl = acl_get_link_np(path, ACL_TYPE_EXTENDED) else { return [] }
    defer { acl_free(UnsafeMutableRawPointer(acl)) }
    guard let t = acl_to_text(acl, nil) else { return [] }
    defer { acl_free(UnsafeMutableRawPointer(t)) }
    // Lines look like: user:<uuid>:<name>:<uid>:allow:read
    return String(cString: t).split(separator: "\n").compactMap { line in
        let f = line.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        guard f.count >= 6, f[0] == "user", f[4] == "allow", f[5].split(separator: ",").contains("read") else { return nil }
        return f[2]
    }
}

/// Release builds refuse to run if their own files could be swapped by a non-root user.
func checkRootOwned(_ path: String) throws {
    var st = stat()
    guard lstat(path, &st) == 0 else { throw Failure("\(path): \(String(cString: strerror(errno)))") }
    guard (st.st_mode & S_IFMT) != S_IFLNK else { throw Failure("\(path) is a symlink") }
    guard !aclAllowsWrite(path) else { throw Failure("\(path) has an access list that lets someone else change it") }
    guard st.st_uid == 0 else { throw Failure("\(path) isn't owned by root") }
    guard st.st_mode & 0o022 == 0 else { throw Failure("\(path) is writable by group or others") }
}

/// The same check for a folder and every folder above it: whoever can rename a parent can swap the child.
func checkRootOwnedChain(_ dir: String) throws {
    var p = (dir as NSString).standardizingPath
    while true {
        try checkRootOwned(p)
        if p == "/" { break }
        p = (p as NSString).deletingLastPathComponent
    }
}

func ownExecutablePath() -> String? {
    var buf = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    let n = proc_pidpath(getpid(), &buf, UInt32(buf.count))
    guard n > 0 else { return nil }
    return String(cString: buf)
}

func homeDirectory() -> String {
    if let pw = getpwuid(getuid()), let d = pw.pointee.pw_dir { return String(cString: d) }
    return NSHomeDirectory()
}

func userName() -> String {
    if let pw = getpwuid(getuid()), let n = pw.pointee.pw_name { return String(cString: n) }
    return ""
}
