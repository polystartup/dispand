#!/usr/bin/env bash
# pull-image.sh with a fake Docker that refuses the first pulls: CI meets a refusal only by chance.
set -euo pipefail
FAKE=$(mktemp -d)
export FAKE
trap 'rm -rf "$FAKE"' EXIT
# Refuses $REFUSED pulls; $LOCAL is the one image it has. Pauses are recorded, not waited for.
cat >"$FAKE/docker" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = image ]; then [ "$3" = "$LOCAL" ]; exit; fi
echo "${@: -1}" >>"$FAKE/pulls"
[ "$(wc -l <"$FAKE/pulls")" -gt "$REFUSED" ]
EOF
printf '#!/usr/bin/env bash\necho "$1" >>"$FAKE/pauses"\n' >"$FAKE/sleep"
chmod +x "$FAKE/docker" "$FAKE/sleep"

# $1: the image Docker has, $2: pulls refused, $3: what is printed, $4: pulls made, $5: seconds waited.
check() {
  : >"$FAKE/pulls"
  : >"$FAKE/pauses"
  local printed pulls waited
  printed=$(LOCAL="$1" REFUSED="$2" PATH="$FAKE:$PATH" "$(dirname "$0")/pull-image.sh" a/b:1@sha256:c 2>/dev/null) || printed=failed
  pulls=$(wc -l <"$FAKE/pulls")
  waited=$(awk '{ s += $1 } END { print s + 0 }' "$FAKE/pauses")
  if [ "$printed $((pulls)) $waited" != "$3 $4 $5" ]; then
    echo "::error::Docker has '$1', $2 pulls refused: got '$printed $((pulls)) $waited', expected '$3 $4 $5'"
    exit 1
  fi
}
check "" 0 mirror.gcr.io/a/b:1@sha256:c 1 0
check "" 2 mirror.gcr.io/a/b:1@sha256:c 3 15
check "" 5 docker.io/a/b:1@sha256:c 6 75
check "" 99 failed 10 150
check docker.io/a/b:1@sha256:c 99 docker.io/a/b:1@sha256:c 0 0
echo "ok: pull-image.sh retries, then falls back to Docker Hub"
