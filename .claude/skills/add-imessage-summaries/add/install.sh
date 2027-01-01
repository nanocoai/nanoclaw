#!/bin/bash
# Installs the iMessage reader. Run from the NanoClaw project root, after build.sh:
#   sudo .claude/skills/add-imessage-summaries/add/install.sh
# Everything installed is owned by root, so nothing running as you can change what it reads.
# The builds sit in your own folder, so this first copies them into a folder only root can open,
# then checks, shows and installs only those copies. Changing the build files after that changes nothing.
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
fail() { echo "$1" >&2; exit 1; }
[[ $EUID -eq 0 ]] || fail "Run with sudo: sudo $0"
USER_NAME="${SUDO_USER:?Run this with sudo from your own account}"
USER_ID="$(id -u "$USER_NAME")"
APP="/Library/Application Support/imsg-reader"
BIN=/usr/local/libexec
LABEL=com.nanoclaw.imsg-reader
PLIST="/Library/LaunchAgents/$LABEL.plist"
BUILD="${BUILD_DIR:-$PWD/dist/imsg-reader}/release"
NAMES=(imsg-reader imsg-reader-config)

# Whoever can rename a folder can swap what's in it, so every folder above the install must be root's.
check_root_chain() {
  local p="$1"
  while :; do
    [[ ! -L "$p" ]] || fail "$p is a symlink. Nothing installed."
    [[ "$(stat -f %u "$p")" == 0 ]] || fail "$p isn't owned by root. Nothing installed."
    (( (8#$(stat -f %Lp "$p") & 8#022) == 0 )) || fail "$p is writable by group or others. Nothing installed."
    [[ "$p" == / ]] && break
    p="$(dirname "$p")"
  done
}

for b in "${NAMES[@]}"; do
  [[ -f "$BUILD/$b" && ! -L "$BUILD/$b" ]] || fail "Missing $BUILD/$b. Run build.sh first, without sudo, from the project root."
done
install -d -o root -g wheel -m 755 "$BIN" "$APP"
check_root_chain "$BIN"
check_root_chain "$APP"
check_root_chain /Library/LaunchAgents

STAGE="$(mktemp -d "$APP/.install.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
for b in "${NAMES[@]}"; do
  cp -X "$BUILD/$b" "$STAGE/$b"
  chown root:wheel "$STAGE/$b"
  chmod 755 "$STAGE/$b"
done

# From here on, only the root-owned copies are used.
declare -a HASHES
for i in "${!NAMES[@]}"; do
  b="${NAMES[$i]}"
  # Capture first: piping into grep -q can kill codesign mid-output, and pipefail then reads that as a failure.
  sig="$(codesign -dv "$STAGE/$b" 2>&1)" || true
  [[ "$sig" == *"flags="*"runtime"* ]] || fail "$b isn't signed with the hardened runtime. Run build.sh again."
  codesign --verify --strict "$STAGE/$b" || fail "$b's signature doesn't verify. Run build.sh again."
  HASHES[$i]="$(shasum -a 256 "$STAGE/$b" | awk '{print $1}')"
done

echo "About to install these builds:"
for i in "${!NAMES[@]}"; do echo "${HASHES[$i]}  ${NAMES[$i]}"; done
read -r -p "Do these match the hashes build.sh printed? [y/N] " ok
[[ "$ok" == "y" || "$ok" == "Y" ]] || { echo "Stopped. Nothing installed."; exit 1; }

for b in "${NAMES[@]}"; do
  install -o root -g wheel -m 755 "$STAGE/$b" "$BIN/.$b.new"
  mv -f "$BIN/.$b.new" "$BIN/$b"
done
# Nothing installed runs until it matches what was shown.
for i in "${!NAMES[@]}"; do
  b="${NAMES[$i]}"
  if [[ "$(shasum -a 256 "$BIN/$b" | awk '{print $1}')" != "${HASHES[$i]}" ]] || ! codesign --verify --strict "$BIN/$b"; then
    rm -f "$BIN/imsg-reader" "$BIN/imsg-reader-config"
    fail "The installed $b doesn't match the build you approved. Removed both binaries; nothing was run."
  fi
done

# A new config allows nothing: no threads, setup on so the next run lists chats to pick from.
# An existing one is kept and re-saved with this version's permissions.
SUDO_USER="$USER_NAME" "$BIN/imsg-reader-config" init

# The job file is written here, not copied from your folder.
cat > "$STAGE/job.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$LABEL</string>
	<key>Program</key>
	<string>$BIN/imsg-reader</string>
	<key>StartInterval</key>
	<integer>300</integer>
	<key>RunAtLoad</key>
	<true/>
	<key>LimitLoadToSessionType</key>
	<string>Aqua</string>
	<key>Nice</key>
	<integer>5</integer>
	<key>StandardOutPath</key>
	<string>/dev/null</string>
	<key>StandardErrorPath</key>
	<string>/dev/null</string>
</dict>
</plist>
EOF
plutil -lint "$STAGE/job.plist" >/dev/null
install -o root -g wheel -m 644 "$STAGE/job.plist" "$PLIST"
launchctl bootout "gui/$USER_ID/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$USER_ID" "$PLIST"

cat <<EOF

Installed. Next:
1. Full Disk Access for the reader, and nothing else new:
   System Settings > Privacy & Security > Full Disk Access > + > press Cmd-Shift-G,
   type $BIN/imsg-reader, Open, and switch it on.
   (If an older imsg-reader entry is there from a previous install, remove it: each build needs its own grant.)
2. $BIN/imsg-reader-config run-now        lists your chats (names and members, no message text)
3. sudo $BIN/imsg-reader-config add-thread   pick the chat, name it and its members
4. sudo $BIN/imsg-reader-config setup off
5. $BIN/imsg-reader-config run-now, then: $BIN/imsg-reader-config status
EOF
sudo -u "$USER_NAME" open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles" 2>/dev/null || true
