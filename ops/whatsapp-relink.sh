#!/usr/bin/env bash
# Re-link the bot's WhatsApp device after a logout.
#
# WhatsApp severs the companion link (logs show:
#   "WhatsApp connection closed reason=401" / "WhatsApp logged out")
# usually because the phone that owns the bot's number was offline > ~14 days,
# so WhatsApp auto-unlinked the companion. This re-pairs it.
#
# Stops the host, archives the dead creds, runs the pairing, restarts. If the
# pairing doesn't complete, the previous creds are restored — a failed attempt
# never leaves the bot worse off than it already was.
#
# Usage:
#   ops/whatsapp-relink.sh <phone-digits>   # pairing code; country code first, no +  (e.g. 972501234567)
#   ops/whatsapp-relink.sh --qr             # scan a QR with the bot's phone camera
#
# Have the bot's phone ready FIRST: WhatsApp -> Linked Devices -> Link a Device
# (-> "Link with phone number instead" for the code method). A code expires ~60s.
#
# Prevention: open WhatsApp on that phone at least every couple of weeks (or keep
# it powered on wifi) so the companion link doesn't auto-expire again.
set -uo pipefail
cd "$(dirname "$0")/.."

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
umask 022

case "${1:-}" in
  --qr)   METHOD=qr;           AUTH_ARGS=(--method qr) ;;
  [0-9]*) METHOD=pairing-code; AUTH_ARGS=(--method pairing-code --phone "$1") ;;
  *) echo "usage: ops/whatsapp-relink.sh <phone-digits>   (e.g. 972501234567)"
     echo "       ops/whatsapp-relink.sh --qr"; exit 2 ;;
esac

UNIT="$(systemctl --user list-units --type=service --plain --no-legend 'nanoclaw-v2-*' 2>/dev/null | awk 'NR==1{print $1}')"
[ -n "$UNIT" ] || { echo "[relink] ERROR: no nanoclaw-v2-* user service found — run on the box as the service user."; exit 1; }

linked() { node -e "try{process.exit(JSON.parse(require('fs').readFileSync('store/auth/creds.json','utf-8')).account?0:1)}catch(e){process.exit(1)}"; }

echo "[relink] stopping $UNIT ..."
systemctl --user stop "$UNIT" || true

BAK=""
if [ -e store/auth ]; then
  BAK="store/auth.dead.$(date +%Y%m%d-%H%M%S)"
  mv store/auth "$BAK" && echo "[relink] archived old creds -> $BAK"
fi
mkdir -p store/auth
rm -f store/pairing-code.txt

echo "[relink] pairing ($METHOD). On the bot's phone: WhatsApp -> Linked Devices -> Link a Device."
# Run the auth step in the FOREGROUND. It must keep the terminal — backgrounding
# it makes it exit immediately (rc=0) without ever pairing. Use the supported
# entrypoint `setup/index.ts --step whatsapp-auth` (calling setup/whatsapp-auth.ts
# directly is a no-op). Surface the code via a harmless background file-poller.
POLLER=""
if [ "$METHOD" = pairing-code ]; then
  ( for _ in $(seq 1 30); do
      if [ -s store/pairing-code.txt ]; then
        printf '\n  >>> PAIRING CODE: %s   — enter it on the phone (~60s) <<<\n\n' "$(cat store/pairing-code.txt)"
        break
      fi
      sleep 1
    done ) &
  POLLER=$!
fi

pnpm exec tsx setup/index.ts --step whatsapp-auth -- "${AUTH_ARGS[@]}"
AUTH_RC=$?
[ -n "$POLLER" ] && kill "$POLLER" 2>/dev/null || true
if [ "$AUTH_RC" = 0 ] && linked; then OK=1; else OK=0; fi

if [ "$OK" = 1 ]; then
  echo "[relink] linked ✓"
else
  echo "[relink] pairing did not complete (rc=$AUTH_RC) — restoring previous creds." >&2
  rm -rf store/auth
  if [ -n "$BAK" ]; then mv "$BAK" store/auth; else mkdir -p store/auth; fi
fi

echo "[relink] starting $UNIT ..."
systemctl --user start "$UNIT"
sleep 6
grep -E "Connected to WhatsApp|NanoClaw running|logged out" logs/nanoclaw.log | tail -3 || true

if [ "$OK" = 1 ]; then
  echo "[relink] done. Keep that phone online periodically to avoid the ~14-day auto-unlink."
else
  echo "[relink] FAILED — bot restarted on the previous (dead) creds. Fix the issue and re-run." >&2
  exit 1
fi
