#!/usr/bin/env bash
# stack-heavy.sh with a fake gh: every case that must run the heavy jobs does.
set -euo pipefail
FAKE=$(mktemp -d)
export FAKE
trap 'rm -rf "$FAKE"' EXIT
# Answers `pr view` with $FORCED, `pr list` with $ABOVE; "fail" makes that call fail. Records `pr list`'s --base.
cat >"$FAKE/gh" <<'EOF'
#!/usr/bin/env bash
case "$2" in view) out=$FORCED ;; list) out=$ABOVE; printf '%s\n' "${@:6:1}" >"$FAKE/base" ;; esac
[ "$out" != fail ] && echo "$out"
EOF
chmod +x "$FAKE/gh"

# $1: event, $2: head repository, $3: label forced, $4: pull requests above, $5: what is printed.
check() {
  local printed
  # shellcheck disable=SC2016 # a head ref that would run a command if it went through a shell
  printed=$(EVENT="$1" REPO=o/r PR=7 HEAD_REF='a b;$(touch x)' HEAD_REPO="$2" FORCED="$3" ABOVE="$4" GITHUB_OUTPUT='' \
    PATH="$FAKE:$PATH" "$(dirname "$0")/stack-heavy.sh" 2>/dev/null | grep '^heavy=') || printed=failed
  if [ "$printed" != "$5" ]; then
    echo "::error::$1 from $2, forced $3, $4 above: got '$printed', expected '$5'"
    exit 1
  fi
}
check pull_request o/r false 1 heavy=false
check pull_request o/r false 0 heavy=true
check pull_request o/r true 1 heavy=true
check pull_request fork/r false 1 heavy=true
check merge_group o/r false 1 heavy=true
check push o/r false 1 heavy=true
check pull_request o/r fail 1 heavy=true
check pull_request o/r false fail heavy=true
check pull_request o/r false '' heavy=true
# The head's name goes to gh as one argument, never through a shell.
check pull_request o/r false 1 heavy=false
# shellcheck disable=SC2016
[ "$(cat "$FAKE/base")" = 'a b;$(touch x)' ] && [ ! -e x ] || { echo "::error::head ref not passed as is"; exit 1; }
echo "stack-heavy.sh: all cases pass"
