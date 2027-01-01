#!/usr/bin/env bash
# store-secrets.sh — copy the bridge password and Bridge's TLS certificate from
# the vault into this NanoClaw install, without either crossing stdout.
#
# Run from the project root after the Bridge login (init). Set-if-absent, like
# the skill engine's env-set: an existing PROTON_MAIL_BRIDGE_PASSWORD is left
# alone, unless --reread is given: then it is replaced once the new one has been
# read. (Don't delete the line instead: for a Bridge from before the owner
# labels it is what shows that the Bridge is this checkout's.)
#
# Runs owner-check.sh first and stops if it refuses: the vault's names are the
# same for every checkout on the host, so without it a second checkout would
# copy the first one's credentials. Prints only what it did — never the
# password — so the setup log and terminal stay clean:
#   - PROTON_MAIL_BRIDGE_PASSWORD in .env (.env kept mode 600)
#   - store/proton-mail/bridge-cert.pem, and PROTON_MAIL_TLS_CA_FILE pointing
#     at it, so the adapter verifies Bridge's certificate instead of trusting
#     whatever answers on loopback.
set -euo pipefail
umask 077
# The names owner-check.sh checks, so the vault read is the one it passed.
VOLUME=${PROTON_BRIDGE_NAME:-nanoclaw-proton-bridge}
IMAGE=$VOLUME:latest
ENV_FILE=.env
CERT=store/proton-mail/bridge-cert.pem
REREAD=
case "${1:-}" in
  "") ;;
  --reread) REREAD=1 ;;
  *) echo "usage: store-secrets.sh [--reread]" >&2; exit 2 ;;
esac

bash "$(dirname "$0")/owner-check.sh" >/dev/null

# PROTON_BRIDGE_ACCOUNT (primary address) picks the account when Bridge
# holds several (see bridge-secrets.sh): from the environment, else from
# .env, where it is kept so every later run picks the same account.
PROTON_BRIDGE_ACCOUNT=$(bash "$(dirname "$0")/bridge-account.sh" "$ENV_FILE")
export PROTON_BRIDGE_ACCOUNT
read_field() {
  docker run --rm --log-driver none -e PROTON_BRIDGE_ACCOUNT -v "$VOLUME:/root" "$IMAGE" secrets "$1"
}
has_key() {
  grep -Eq "^$1=.+" "$ENV_FILE" 2>/dev/null
}
append() {
  [[ -s "$ENV_FILE" && -n "$(tail -c1 "$ENV_FILE")" ]] && printf '\n' >>"$ENV_FILE"
  printf '%s=%s\n' "$1" "$2" >>"$ENV_FILE"
}

touch "$ENV_FILE"
chmod 600 "$ENV_FILE"

if [[ -z $REREAD ]] && has_key PROTON_MAIL_BRIDGE_PASSWORD; then
  echo "PROTON_MAIL_BRIDGE_PASSWORD already set in .env — left as is"
else
  pw=$(read_field password)
  [[ $pw =~ ^[A-Za-z0-9+/_-]{20,}$ ]] || { echo "could not read the bridge password from the vault" >&2; exit 1; }
  if grep -q '^PROTON_MAIL_BRIDGE_PASSWORD=' "$ENV_FILE"; then
    # The old line goes only now that the new password is in hand, and .env
    # (other secrets live there) is replaced whole, by a finished file beside
    # it: beside the real file when .env is a symlink, which stays one.
    target=$ENV_FILE
    if [[ -L "$ENV_FILE" ]]; then target=$(readlink -f "$ENV_FILE"); fi
    new=$(mktemp "$target.XXXXXX")
    if ! PW=$pw awk '/^PROTON_MAIL_BRIDGE_PASSWORD=/ { if (!done++) print "PROTON_MAIL_BRIDGE_PASSWORD=" ENVIRON["PW"]; next } { print }' "$ENV_FILE" >"$new"; then
      rm -f -- "${new:?}"
      echo "could not rewrite $ENV_FILE — left as it was" >&2
      exit 1
    fi
    mv -f -- "$new" "$target"
  else
    append PROTON_MAIL_BRIDGE_PASSWORD "$pw"
  fi
  echo "PROTON_MAIL_BRIDGE_PASSWORD written to .env (${#pw} characters)"
  unset pw
fi

mkdir -p "$(dirname "$CERT")"
tmp=$(mktemp "$CERT.XXXXXX")
read_field cert >"$tmp"
if ! openssl x509 -in "$tmp" -noout 2>/dev/null; then
  rm -f -- "${tmp:?}"
  echo "could not read Bridge's certificate from the vault" >&2
  exit 1
fi
mv -f -- "$tmp" "$CERT"
chmod 644 "$CERT"
echo "Bridge certificate saved to $CERT ($(openssl x509 -in "$CERT" -noout -fingerprint -sha256 | cut -d= -f2))"
if has_key PROTON_MAIL_TLS_CA_FILE; then
  echo "PROTON_MAIL_TLS_CA_FILE already set in .env — left as is"
else
  append PROTON_MAIL_TLS_CA_FILE "$CERT"
  echo "PROTON_MAIL_TLS_CA_FILE=$CERT written to .env"
fi
