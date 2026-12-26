#!/usr/bin/env bash
# stack-heavy.sh with a fake gh: every case that must run the heavy jobs does.
set -euo pipefail
FAKE=$(mktemp -d)
export FAKE
trap 'rm -rf "$FAKE"' EXIT
# `pr view` answers $FORCED, `pr list` $ABOVE (the heads of the same-repository pull requests above),
# `api` (the comparison of this head with one of them) $COMPARE. "fail" fails that call. Records
# `pr list`'s --base.
cat >"$FAKE/gh" <<'FAKE'
#!/usr/bin/env bash
case "$1 $2" in
  "pr view") out=$FORCED ;;
  "pr list") out=$ABOVE; printf '%s\n' "$6" >"$FAKE/base" ;;
  api*) out=$COMPARE ;;
esac
[ "$out" != fail ] && echo "$out"
FAKE
chmod +x "$FAKE/gh"

# $1: event, $2: head repository, $3: label forced, $4: heads above, $5: comparison, $6: what is printed.
# $QUEUE_ONLY and $REF (the head's name), when set, are passed as they are.
# shellcheck disable=SC2016 # a head ref that would run a command if it went through a shell
weird='a b;$(touch x)'
check() {
  local printed
  printed=$(QUEUE_ONLY="${QUEUE_ONLY:-}" EVENT="$1" REPO=o/r PR=7 HEAD_REF="${REF:-$weird}" HEAD_SHA=abc HEAD_REPO="$2" FORCED="$3" ABOVE="$4" \
    COMPARE="$5" GITHUB_OUTPUT='' PATH="$FAKE:$PATH" "$(dirname "$0")/stack-heavy.sh" 2>/dev/null | grep '^heavy=') ||
    printed=failed
  if [ "$printed" != "$6" ]; then
    echo "::error::$1 from $2, forced $3, above '$4', compared $5: got '$printed', expected '$6'"
    exit 1
  fi
}
check pull_request o/r false def ahead heavy=false
check pull_request o/r false def identical heavy=false
check pull_request o/r false def diverged heavy=true
check pull_request o/r false def behind heavy=true
check pull_request o/r false def fail heavy=true
check pull_request o/r false '' ahead heavy=true
check pull_request o/r true def ahead heavy=true
check pull_request fork/r false def ahead heavy=true
check merge_group o/r false def ahead heavy=true
check push o/r false def ahead heavy=true
check pull_request o/r fail def ahead heavy=true
check pull_request o/r false fail ahead heavy=true
# The head's name goes to gh as one argument, never through a shell.
check pull_request o/r false def ahead heavy=false
# shellcheck disable=SC2016
[ "$(cat "$FAKE/base")" = 'a b;$(touch x)' ] && [ ! -e x ] || { echo "::error::head ref not passed as is"; exit 1; }
# Two-step CI: every pull request from this repository is light, the merge queue's are heavy.
QUEUE_ONLY=true
check pull_request o/r false '' ahead heavy=false
check pull_request o/r true '' ahead heavy=true
check pull_request fork/r false '' ahead heavy=true
check merge_group o/r false '' ahead heavy=true
check pull_request o/r fail '' ahead heavy=true
REF=mergify/merge-queue/default-1a2b check pull_request o/r false '' ahead heavy=true
QUEUE_ONLY=
REF=mergify/merge-queue/default-1a2b check pull_request o/r false def ahead heavy=true
echo "stack-heavy.sh: all cases pass"
