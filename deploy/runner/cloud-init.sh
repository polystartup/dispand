#!/usr/bin/env bash
# Installs a Dispand runner on a Debian, Ubuntu or Fedora machine: Docker and gVisor from their
# official sources, then the runner's supervisor container, which restarts always. Run it as root,
# as the VM's user data or by hand; running it again changes nothing. It keeps what is there: an
# installed Docker, its settings (gVisor's runtime is added to daemon.json, after a copy of it), and
# a dispand-runner container. It holds no secret and no server address: you pair the runner
# afterwards, in an SSH or console session.
set -euo pipefail

# The runner image: one to pin (DISPAND_RUNNER_IMAGE, or the file /etc/dispand-runner/image, which
# a cloud-init seed can write), or `latest`. Pairing names the one built from Dispand's own commit,
# and an outdated runner's card gives the command that moves it there.
image="${DISPAND_RUNNER_IMAGE:-$(cat /etc/dispand-runner/image 2>/dev/null || true)}"
image="${image:-ghcr.io/polystartup/dispand-runner:latest}"
export DEBIAN_FRONTEND=noninteractive
# Where gVisor's binaries go on Fedora, which sudo's own PATH there leaves out.
export PATH="$PATH:/usr/local/bin"

if [ "$(id -u)" != 0 ]; then echo "cloud-init.sh: run it as root" >&2; exit 1; fi
# shellcheck source=/dev/null
. /etc/os-release
case "$ID" in debian | ubuntu | fedora) ;; *) echo "cloud-init.sh: Debian, Ubuntu or Fedora only, not $ID" >&2; exit 1 ;; esac

# Adds an apt repository signed by the key at <key url>: <name> <key url> <repository>.
add_repo() {
  local arch
  arch="$(dpkg --print-architecture)"
  apt-get update
  apt-get install -y --no-install-recommends ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL --proto '=https' --tlsv1.2 "$2" -o "/etc/apt/keyrings/$1.asc"
  echo "deb [arch=$arch signed-by=/etc/apt/keyrings/$1.asc] $3" >"/etc/apt/sources.list.d/$1.list"
  apt-get update
}

if command -v docker >/dev/null; then :
elif [ "$ID" = fedora ]; then
  # Docker's own packages, as on Debian and Ubuntu: Fedora's moby-engine labels containers for
  # SELinux, which gVisor refuses.
  curl -fsSL --proto '=https' --tlsv1.2 https://download.docker.com/linux/fedora/docker-ce.repo -o /etc/yum.repos.d/docker-ce.repo
  dnf install -y docker-ce docker-ce-cli containerd.io
else
  add_repo docker "https://download.docker.com/linux/$ID/gpg" \
    "https://download.docker.com/linux/$ID ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable"
  apt-get install -y docker-ce docker-ce-cli containerd.io
fi
systemctl enable --now docker

# `runsc install` (which gVisor's Debian package also runs) adds its runtime to daemon.json and keeps
# every other setting there; a copy of them comes first.
if [ -e /etc/docker/daemon.json ] && ! grep -q '"runsc"' /etc/docker/daemon.json; then
  cp -p /etc/docker/daemon.json "/etc/docker/daemon.json.$(date +%Y%m%d%H%M%S).bak"
fi
if command -v runsc >/dev/null; then :
elif [ "$ID" = fedora ]; then
  # No rpm repository: gVisor's release (runsc and the helpers it runs from gvisor-bin/ next to it, as
  # its Debian package lays them out), checked against its published checksum.
  dnf install -y bzip2
  (
    cd "$(mktemp -d)"
    url="https://storage.googleapis.com/gvisor/releases/release/latest/$(uname -m)"
    curl -fsSL --proto '=https' --tlsv1.2 -O "$url/gvisor.tar.bz2" -O "$url/gvisor.tar.bz2.sha512"
    sha512sum -c gvisor.tar.bz2.sha512
    tar -xjf gvisor.tar.bz2 --no-same-owner -C /usr/local/bin
  )
else
  add_repo gvisor https://gvisor.dev/archive.key "https://storage.googleapis.com/gvisor/releases release main"
  apt-get install -y runsc
fi
if ! docker info --format '{{json .Runtimes}}' | grep -q '"runsc"'; then
  runsc install
  # A reload registers the runtime without restarting running containers.
  systemctl reload docker
fi

# The supervisor alone gets the Docker socket (root on this host) and its group, to start one
# worker per conversation; its state (pairing, CLI logins, model keys) is the dispand-runner
# volume.
if ! docker container inspect dispand-runner >/dev/null 2>&1; then
  # Dispand is published a few minutes before the runner image it names: wait up to 5 minutes
  # for an image that isn't here yet (`docker run` below fails if it never comes).
  for _ in $(seq 30); do
    { docker image inspect "$image" >/dev/null 2>&1 || docker pull -q "$image" >/dev/null; } && break
    sleep 10
  done
  # The machine's name, which pairing shows the manager who approves it.
  # It drains before it stops (`DISPAND_RUNNER_DRAIN`): 8 minutes, past its 5 to end turns and 2 to end calls.
  docker run -d --name dispand-runner --restart always --hostname "$(hostname)" \
    --stop-timeout 480 -e DISPAND_RUNNER_DRAIN=1 \
    -v dispand-runner:/var/lib/dispand-runner \
    -v /var/run/docker.sock:/var/run/docker.sock \
    --group-add "$(stat -c %g /var/run/docker.sock)" \
    "$image" >/dev/null
fi

cat <<'EOF'
The Dispand runner is installed and waits to be paired. Pair it from an SSH or console session
on this machine:

  sudo docker exec -it dispand-runner dispand-runner pair --server https://<your Dispand> --root /var/lib/dispand-runner/work

It shows a link: open it as a manager of the workspace the runner joins, check the code and the
machine, and approve it. Then set the provider API key its workers use (anthropic or openai; it
asks for the key), and restart the runner:

  sudo docker exec -it dispand-runner dispand-runner model-key anthropic
  sudo docker restart dispand-runner
EOF
