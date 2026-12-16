#!/usr/bin/env bash
# Smoke test of the app image: `.github/smoke-app-image.sh <image> [previous-image]`.
# Starts the image as deploy/compose.yaml does, on an empty PostgreSQL, and checks it answers:
# /api/health (the app migrates at boot), / and /login redirecting to /setup (no account yet),
# /setup. Then starts it again on the same database (migrations are idempotent on restart), and
# checks its third-party notices. With a
# previous image (the published `latest`), it then starts that one on a new database, seeds it
# through its API (the first account, an agent with a schedule and its Job, a data table with a row,
# a page) and starts the image over it: its migrations must run on those rows, sign-in must work and
# every seeded row must read back as it was. The API, not SQL, keeps the seed valid as the schema
# changes. The seed calls the previous image: a seeded procedure that comes to require a new input
# gets it here in the same change (the previous image's schemas drop keys they don't know).
set -euo pipefail
image="$1" previous="${2:-}"
net="dispand-smoke-$$"
# Throwaway values, valid for this run only.
code=smoke-setup-code-0123456789 email=smoke@example.com password=smoke-only-password
env=(
  -e DATABASE_URL=postgres://dispand:smoke@postgres:5432/dispand
  -e BETTER_AUTH_URL=http://localhost:3000
  -e BETTER_AUTH_SECRET=smoke-only-secret-0123456789abcdef
  -e DISPAND_SETUP_CODE="$code"
  -e DISPAND_SECRET_KEY="$(openssl rand -base64 32)"
  -e DISPAND_FILES_DIR=/data/files
)
jar=$(mktemp)
owner="" stage=""

cleanup() { docker rm -fv "$net-app" "$net-pg" >/dev/null 2>&1 || true; docker network rm "$net" >/dev/null 2>&1 || true; docker volume rm "$net-files" >/dev/null 2>&1 || true; rm -f "$jar"; }
trap cleanup EXIT

docker network create "$net" >/dev/null

# Starts an empty PostgreSQL, as compose does.
postgres() {
  docker rm -fv "$net-pg" >/dev/null 2>&1 || true
  docker run -d --name "$net-pg" --network "$net" --network-alias postgres \
    -e POSTGRES_USER=dispand -e POSTGRES_PASSWORD=smoke -e POSTGRES_DB=dispand \
    -e POSTGRES_INITDB_ARGS="--locale-provider=builtin --locale=C.UTF-8" \
    postgres:18@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328 >/dev/null
  for _ in $(seq 60); do docker exec "$net-pg" pg_isready -q -U dispand -d dispand && break; sleep 1; done
}

# Starts $1 as compose does, waits for /api/health to answer 200, and checks the pages: setup until
# the first account exists, sign-in once it does.
start() {
  docker rm -f "$net-app" >/dev/null 2>&1 || true
  docker run -d --name "$net-app" --network "$net" -p 127.0.0.1:3000:3000 "${env[@]}" \
    --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
    -v "$net-files:/data" "$1" >/dev/null
  local status=""
  for _ in $(seq 90); do
    status=$(curl -s -m 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true)
    [ "$status" = 200 ] && break
    sleep 1
  done
  if [ "$status" != 200 ]; then
    echo "::error::$1 did not answer 200 on /api/health (last: ${status:-none})"
    docker logs "$net-app"
    exit 1
  fi
  if [ -z "$owner" ]; then
    check / 307 /setup
    check /login 307 /setup
    check /setup 200
  else
    check / 307 /login
    check /login 200
  fi
  echo "ok: $1"
}

# check <path> <status> [location]
check() {
  local out
  out=$(curl -s -m 10 -o /dev/null -w '%{http_code} %{redirect_url}' "http://127.0.0.1:3000$1" || true)
  if [ "${out%% *}" != "$2" ] || { [ -n "${3:-}" ] && [ "${out#* }" != "http://127.0.0.1:3000$3" ]; }; then
    echo "::error::GET $1 answered '$out', expected $2 ${3:-}"
    docker logs "$net-app"
    exit 1
  fi
}

# fail <message>: to stderr, as the callers' output is often captured.
fail() {
  echo "::error::$1 $stage" >&2
  docker logs "$net-app" >&2
  exit 1
}

# rpc <procedure> <input>: calls the procedure with the session in $jar and prints its result.
rpc() {
  local out
  out=$(curl -s -m 30 -b "$jar" -H 'x-csrf-token: orpc' -H 'content-type: application/json' \
    -d "{\"json\":$2}" -w '\n%{http_code}' "http://127.0.0.1:3000/api/rpc/$1" || true)
  [ "${out##*$'\n'}" = 200 ] || fail "$1 answered '${out//$'\n'/ }'"
  jq -c .json <<<"${out%$'\n'*}"
}

# Signs the first account in on a new session.
signin() {
  local status
  status=$(curl -s -m 30 -c "$jar" -o /dev/null -w '%{http_code}' -H 'content-type: application/json' \
    -d "{\"email\":\"$email\",\"password\":\"$password\"}" http://127.0.0.1:3000/api/auth/sign-in/email || true)
  [ "$status" = 200 ] || fail "sign-in answered $status"
  [ "$(rpc auth/me '{}' | jq -r .ownerId)" = "$owner" ] || fail "the session is not the first account's"
}

# Seeds the first account and its rows through the app's API, then reads each row back by id
# (`reads`, `before`) to compare after the upgrade.
seed() {
  stage="(seeding through $previous)"
  owner=$(rpc auth/setup "{\"name\":\"Smoke\",\"email\":\"$email\",\"password\":\"$password\",\"setupCode\":\"$code\"}" | jq -er .ownerId)
  signin
  local harness agent trigger table row page job running
  harness=$(rpc harnesses/create '{"type":"cloud","name":"Smoke model","kind":"openai-compatible","baseUrl":"http://127.0.0.1:9/v1","model":"smoke-model","systemPrompt":""}' | jq -er .id)
  agent=$(rpc agents/create "{\"name\":\"Smoke agent\",\"harnessId\":\"$harness\",\"systemPrompt\":\"You check upgrades.\"}" | jq -er .id)
  # Fires at the next minute; nothing answers on the harness's address, so its Job is stopped below.
  trigger=$(rpc triggers/create "{\"agentId\":\"$agent\",\"name\":\"Every minute\",\"instructions\":\"Say hello.\",\"config\":{\"kind\":\"schedule\",\"cron\":\"* * * * *\",\"timezone\":\"UTC\"}}" | jq -er .id)
  table=$(rpc tables/create '{"name":"Smoke notes"}')
  row=$(rpc rows/create "{\"tableId\":$(jq .id <<<"$table"),\"values\":{$(jq '.fields[0].id' <<<"$table"):\"Kept across the upgrade\"}}" | jq -er .id)
  table=$(jq -er .id <<<"$table")
  page=$(rpc pages/create '{"title":"Smoke page"}' | jq -er .id)
  job=""
  for _ in $(seq 60); do
    job=$(rpc jobs/list "{\"triggerId\":\"$trigger\"}" | jq -r '.[0].id // empty')
    [ -n "$job" ] && break
    sleep 2
  done
  [ -n "$job" ] || fail "the schedule started no Job in 2 minutes"
  # Nothing left for the next image to recover: the trigger off, its Jobs stopped.
  rpc triggers/update "{\"id\":\"$trigger\",\"enabled\":false}" >/dev/null
  running=$(rpc jobs/list "{\"triggerId\":\"$trigger\",\"status\":\"running\"}" | jq -r '.[].id')
  for id in $running; do rpc runs/stop "{\"runId\":\"$id\"}" >/dev/null; done
  reads=(
    "harnesses/get {\"id\":\"$harness\"}"
    "agents/get {\"id\":\"$agent\"}"
    "triggers/get {\"id\":\"$trigger\"}"
    "tables/get {\"id\":\"$table\"}"
    "rows/get {\"id\":\"$row\"}"
    "pages/get {\"id\":\"$page\"}"
    "jobs/get {\"id\":\"$job\"}"
    "runs/get {\"runId\":\"$job\"}"
  )
  before=()
  for read in "${reads[@]}"; do before+=("$(rpc "${read%% *}" "${read#* }")"); done
  jq -e '.run.status == "failed" and (.steps | length) > 0' <<<"${before[-1]}" >/dev/null || fail "the Job did not stop with its steps: ${before[-1]}"
}

# Whether every key of the old read is still in the new one with its value (a view may gain fields).
# A disabled schedule's next fire means nothing, a run's steps come in no set order, and a page lost its kind with Home.
kept='
  def norm: del(.nextFireAt) | if .steps then .steps |= sort_by(.id) else . end | if .widgets then del(.kind) else . end;
  def kept($new):
    if type == "object" then ($new | type) == "object" and all(to_entries[]; .key as $k | ($new | has($k)) and (.value | kept($new[$k])))
    elif type == "array" then . as $a | ($new | type) == "array" and length == ($new | length) and all(range(length); . as $i | $a[$i] | kept($new[$i]))
    else . == $new end;
  ($new | norm) as $n | $old | norm | kept($n)'

# Signs in on the upgraded app and reads the seeded rows again.
unchanged() {
  stage="(after the upgrade to $image)"
  signin
  local i after
  for i in "${!reads[@]}"; do
    after=$(rpc "${reads[i]%% *}" "${reads[i]#* }")
    jq -en --argjson old "${before[i]}" --argjson new "$after" "$kept" >/dev/null ||
      fail "${reads[i]%% *} changed: before ${before[i]}, after $after"
  done
  echo "ok: the seeded rows read back unchanged"
}

postgres
start "$image"
start "$image"
# Its third-party notices list what it installs (pg), what each bundle holds (the client's react,
# the server's @tanstack/start-server-core) and what the stylesheet takes in (tailwindcss, the font).
notices=$(docker run --rm --entrypoint cat "$image" /usr/share/doc/dispand/THIRD_PARTY_NOTICES.md)
for pkg in pg react @tanstack/start-server-core tailwindcss @fontsource-variable/hanken-grotesk; do
  grep -q "^## $pkg [0-9]" <<<"$notices" || { echo "::error::$image's third-party notices don't list $pkg"; exit 1; }
done
if [ -n "$previous" ]; then
  postgres
  start "$previous"
  seed
  start "$image"
  unchanged
fi
