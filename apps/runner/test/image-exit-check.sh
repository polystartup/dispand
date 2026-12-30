#!/usr/bin/env bash
# The image exit check, on a host with Docker: from an empty volume the supervisor image waits
# unpaired, `pair` run in the container pairs it against a test server, and the same container
# installs Claude Code (which no image holds) and connects without a restart.
# Usage: image-exit-check.sh <supervisor image>
set -euo pipefail
image="$1"
name="dispand-runner-check-$$"
volume="$name"
port=18765
log="$(mktemp)"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  [ -n "${server:-}" ] && kill "$server" 2>/dev/null || true
  rm -f "$log"
}
trap cleanup EXIT

# The test server: approves the pairing at once, hands out a token once the runner accepts it, logs the WebSocket upgrade.
node -e '
  const http = require("node:http");
  let secret;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      // Pairs as Dispand does, approved at once by a manager: the code for the request, then the approval
      // for its secret (saved unasked: no terminal here), then the token once the runner accepts it.
      const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      const asked = req.url === "/runner/pair-collect" && secret ? JSON.parse(body) : {};
      if (req.url === "/runner/pair") {
        secret = JSON.parse(body).secret;
        json(201, { code: "CHEC-K234", url: "http://127.0.0.1/pair?code=CHEC-K234" });
      } else if (asked.secret !== secret) res.writeHead(401).end();
      else if (!asked.answer) json(200, { status: "approved", runnerId: "r_check", approver: { name: "Check", email: "check@example.com" }, workspace: "Check", unasked: true });
      else if (asked.answer.runnerId === "r_check" && asked.answer.accept) json(200, { runnerId: "r_check", token: "t_check", image: "ghcr.io/polystartup/dispand-runner:latest" });
      else res.writeHead(401).end();
    });
  });
  server.on("upgrade", (req, socket) => {
    console.log(`upgrade ${req.url} ${req.headers.authorization}`);
    socket.destroy();
  });
  server.listen(Number(process.argv[1]), "127.0.0.1");
' "$port" >"$log" &
server=$!
# Listening before the runner pairs against it: any HTTP answer will do.
for _ in $(seq 50); do curl -s -o /dev/null "http://127.0.0.1:$port/" && break; sleep 0.2; done

# Host network: the test server is on the host's loopback, where the runner allows plain http.
# The Docker socket with its group, as the supervisor runs: it says hello only once Docker confirms a previous run's workers gone.
docker run -d --name "$name" --network host --group-add "$(stat -c %g /var/run/docker.sock)" \
  -v /var/run/docker.sock:/var/run/docker.sock -v "$volume:/var/lib/dispand-runner" "$image" >/dev/null
# 180 s: the first start downloads Claude Code before it connects.
wait_for() { for _ in $(seq 180); do if eval "$1"; then return 0; fi; sleep 1; done; echo "timed out: $1" >&2; docker logs "$name" >&2; exit 1; }
wait_for 'docker logs "$name" 2>&1 | grep -q "not paired yet"'
docker exec "$name" dispand-runner pair --server "http://127.0.0.1:$port" --root /var/lib/dispand-runner/work
wait_for 'grep -q "upgrade /runner/ws Bearer t_check" "$log"'
[ "$(docker inspect -f '{{.RestartCount}} {{.State.Running}}' "$name")" = "0 true" ]
[ "$(docker exec "$name" id -u)" != 0 ]
# It may connect before the install ends: waited for on its own. grep without -q reads to the
# end: an early exit would fail the pipe (pipefail).
wait_for 'docker logs "$name" 2>&1 | grep "installed Claude Code" >/dev/null'
docker exec "$name" claude --version | grep "Claude Code" >/dev/null
# Its third-party notices: the runner's bundle (ws), Codex and the docker client.
notices="$(docker exec "$name" cat /usr/share/doc/dispand/THIRD_PARTY_NOTICES.md)"
for pkg in ws @openai/codex "Docker CLI"; do grep -q "^## $pkg " <<<"$notices"; done
echo "exit check passed: paired, installed Claude Code and connected without a restart"
