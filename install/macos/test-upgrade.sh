#!/bin/bash
# Ambit Agent -- end-to-end test of install.sh as an INSTALL and as an UPDATE.
#
# The macOS twin of install/windows/test-upgrade.ps1 (read that for why).
# Runs the real installer the way update.command does:
#   1. fresh install (settings from environment variables)
#   2. update to a newer build with NO settings given: the token and an
#      operator's own config line must survive, and the agent is reloaded
#   3. an update whose build fails: the installed version must be untouched
#      (install.sh builds in a temp folder and only swaps on success)
#   4. a good update after that failure
#
# IT CHANGES THIS MAC'S USER ACCOUNT: it replaces
# ~/Library/Application Support/Ambit Agent and the com.ambitllc.agent
# LaunchAgent. It refuses to run outside CI unless AMBIT_ALLOW_SYSTEM_TEST=1.
#
# Usage (CI):  bash install/macos/test-upgrade.sh <built zip>
set -uo pipefail

if [[ "${CI:-}" != "true" && "${AMBIT_ALLOW_SYSTEM_TEST:-}" != "1" ]]; then
  echo "Refusing to run: this replaces the installed Ambit Agent for this user."
  echo "It is for CI machines. Set AMBIT_ALLOW_SYSTEM_TEST=1 only on a throwaway Mac."
  exit 2
fi

ZIP="${1:?usage: test-upgrade.sh <ambitagent-client-*.zip>}"
ZIP="$(cd "$(dirname "$ZIP")" && pwd)/$(basename "$ZIP")"
HERE="$(cd "$(dirname "$0")" && pwd)"
SUPPORT="$HOME/Library/Application Support/Ambit Agent"
APP="$SUPPORT/app"
CONFIG="$SUPPORT/config"
PLIST="$HOME/Library/LaunchAgents/com.ambitllc.agent.plist"
WORK="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ambit-upgrade-test"
rm -rf "$WORK"; mkdir -p "$WORK"

FAILURES=0
check() { # check <0|1 ok> <what>
  if [[ "$1" == "1" ]]; then printf '\033[0;32m[PASS]\033[0m %s\n' "$2"
  else printf '\033[0;31m[FAIL]\033[0m %s\n' "$2"; FAILURES=$((FAILURES + 1)); fi
}
ok() { if "$@" >/dev/null 2>&1; then echo 1; else echo 0; fi; }
step() { printf '\n\033[0;36m=== %s ===\033[0m\n' "$1"; }
installed_version() { node -p "require(process.argv[1]).version" "$APP/build-info.json" 2>/dev/null; }
config_value() { grep -E "^[[:space:]]*$1[[:space:]]*=" "$CONFIG" 2>/dev/null | tail -1 | sed -E 's/^[^=]*=//; s/^[[:space:]]+//; s/[[:space:]]+$//'; }
clear_settings() { unset AMBIT_ADMIN_URL AMBIT_ENROLLMENT_TOKEN AMBIT_HEADLESS AMBIT_LOG_LEVEL; }

# A copy of the built zip with a different version, optionally with a
# package-lock.json npm ci refuses (the likeliest real failure).
new_variant() { # new_variant <version> [break]
  local dir="$WORK/$1" tmp="$WORK/$1.edit"
  mkdir -p "$dir" "$tmp"
  cp "$HERE/install.sh" "$HERE/uninstall.sh" "$dir/"
  cp "$ZIP" "$dir/ambitagent-client-$1.zip"
  printf '{ "version": "%s" }\n' "$1" > "$tmp/build-info.json"
  [[ "${2:-}" == "break" ]] && printf '{ this is not json' > "$tmp/package-lock.json"
  ( cd "$tmp" && zip -q "$dir/ambitagent-client-$1.zip" * )
  echo "$dir"
}

run_installer() { # run_installer <dir>; sets CODE and LOG
  local dir="$1"
  ( cd "$dir" && bash ./install.sh </dev/null >"$dir/install.log" 2>&1 )
  CODE=$?
  sed 's/^/    | /' "$dir/install.log"
  LOG="$(cat "$dir/install.log")"
}

stamp() { date -u -v+"$1"M +'%Y%m%d-%H%M%S'; }
V1="$(stamp 0)-0000001"; V2="$(stamp 1)-0000002"; V3BAD="$(stamp 2)-0000003"; V4="$(stamp 3)-0000004"
TOKEN='ci-test-enrollment-token'

step "1. Fresh install ($V1)"
clear_settings
export AMBIT_ADMIN_URL='http://127.0.0.1:9' AMBIT_ENROLLMENT_TOKEN="$TOKEN"
run_installer "$(new_variant "$V1")"
check "$([[ $CODE -eq 0 ]] && echo 1 || echo 0)" "fresh install exits 0 (got $CODE)"
check "$([[ "$(installed_version)" == "$V1" ]] && echo 1 || echo 0)" "installed version is $V1 (got $(installed_version))"
check "$([[ "$(config_value ENROLLMENT_TOKEN)" == "$TOKEN" ]] && echo 1 || echo 0)" "config has the enrollment token"
check "$(ok test -f "$PLIST")" "LaunchAgent written"
check "$(ok test -f "$APP/dist/main.js")" "dist/main.js built"
echo 'AMBIT_CHROME_DISABLE_GPU=1' >> "$CONFIG"

step "2. Update to $V2, no settings given"
clear_settings
run_installer "$(new_variant "$V2")"
check "$([[ $CODE -eq 0 ]] && echo 1 || echo 0)" "update exits 0 (got $CODE)"
check "$([[ "$(installed_version)" == "$V2" ]] && echo 1 || echo 0)" "installed version is $V2 (got $(installed_version))"
check "$([[ "$(config_value ENROLLMENT_TOKEN)" == "$TOKEN" ]] && echo 1 || echo 0)" "enrollment token kept without being given"
check "$([[ "$(config_value AMBIT_CHROME_DISABLE_GPU)" == "1" ]] && echo 1 || echo 0)" "the operator's own config line survived"
check "$(ok test -f "$APP/dist/main.js")" "dist/main.js built"

step "3. An update whose build fails ($V3BAD): the installed version must be untouched"
clear_settings
run_installer "$(new_variant "$V3BAD" break)"
check "$([[ $CODE -ne 0 ]] && echo 1 || echo 0)" "failed update exits non-zero (got $CODE)"
check "$([[ "$(installed_version)" == "$V2" ]] && echo 1 || echo 0)" "still on $V2 (got $(installed_version))"
check "$(ok test -f "$APP/dist/main.js")" "the previous build is intact (dist/main.js)"
check "$(ok test -d "$APP/node_modules")" "the previous node_modules is intact"
check "$([[ "$(config_value ENROLLMENT_TOKEN)" == "$TOKEN" ]] && echo 1 || echo 0)" "config untouched by the failed update"

step "4. A good update after the failure ($V4)"
clear_settings
run_installer "$(new_variant "$V4")"
check "$([[ $CODE -eq 0 ]] && echo 1 || echo 0)" "update after a failure exits 0 (got $CODE)"
check "$([[ "$(installed_version)" == "$V4" ]] && echo 1 || echo 0)" "installed version is $V4 (got $(installed_version))"

launchctl unload "$PLIST" 2>/dev/null || true
echo
if [[ $FAILURES -gt 0 ]]; then echo "$FAILURES check(s) FAILED"; exit 1; fi
echo "All checks passed."
