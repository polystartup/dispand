#!/usr/bin/env bash
# Builds the runner's Tart image (Macs with Apple silicon) into <out dir>, as the files `push-tart.sh`
# pushes (config.json, nvram.bin, the disk's compressed parts and their annotations.json): Tart's
# ARM64 Ubuntu image with ../cloud-init.sh run in it up to the runner's container, so
# Docker, gVisor, the runner image <runner image> and the worker image it names are already there.
# `npx dispand runner` clones it and runs cloud-init.sh again, which then only makes the container.
#
# It changes the disk in a chroot, on Linux ARM64 (no VM is booted, so no virtualization is needed),
# then removes everything a VM must make its own: SSH host keys, the machine id, cloud-init's state
# (it runs again on first boot), the random seed, logs; the base image's password is locked and SSH
# refuses passwords. check-tart.sh then checks the disk. Run it as root; needs oras, python3-lz4.
# Usage: build-tart.sh <runner image> <out dir> [<runner image's digest>]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
image="$1"
out="$2"
digest="${3:-}"
# Tart's own Ubuntu image (its guest agent runs `tart exec`), by digest: a new one is a change here.
base=ghcr.io/cirruslabs/ubuntu@sha256:ab0867515d568148f80af720e7594f1f2a822f53af3513213de2dfdef1352dc8
mkdir -p "$out"
work="$(mktemp -d)"
# A private mount: the chroot's mounts under it don't propagate into other mount namespaces (systemd's
# services), which would keep the disk's filesystem mounted, unflushed, after it is unmounted here.
mount --bind "$work" "$work"
mount --make-private "$work"
root="$work/root"
loop=
# The build's Docker daemon and containerd, if started.
stop_daemons() {
  if [ -f "$root/run/docker.pid" ]; then
    kill "$(cat "$root/run/docker.pid")"
    while [ -e "$root/run/docker.pid" ]; do sleep 1; done
  fi
  if [ -f "$root/run/build-containerd.pid" ]; then
    pid="$(cat "$root/run/build-containerd.pid")"
    kill "$pid"
    while kill -0 "$pid" 2>/dev/null; do sleep 1; done
    rm "$root/run/build-containerd.pid"
  fi
  ip link delete dispand-build 2>/dev/null || true
}
done_() {
  stop_daemons
  mountpoint -q "$root" && umount -R "$root"
  [ -n "$loop" ] && losetup -d "$loop"
  umount "$work"
  rm -rf "$work"
}
trap done_ EXIT

# The base image's blobs; its disk, unpacked sparse.
oras manifest fetch "$base" >"$work/manifest.json"
mkdir "$work/blobs"
python3 -c 'import json,sys; [print(l["digest"], l["mediaType"]) for l in json.load(open(sys.argv[1]))["layers"]]' "$work/manifest.json" |
  while read -r digest type; do
    oras blob fetch --output "$work/blobs/${digest#sha256:}" "${base%@*}@$digest"
    case "$type" in
      *.config.v1) cp "$work/blobs/${digest#sha256:}" "$out/config.json" ;;
      *.nvram.v1) cp "$work/blobs/${digest#sha256:}" "$out/nvram.bin" ;;
    esac
  done
python3 "$here/tart-oci.py" unpack "$work/manifest.json" "$work/blobs" "$work/disk.img"
rm -rf "$work/blobs"

loop="$(losetup -fP --show "$work/disk.img")"
mkdir "$root"
mount "${loop}p1" "$root"
mount -t proc proc "$root/proc"
mount -t sysfs sys "$root/sys"
mount -t cgroup2 cgroup2 "$root/sys/fs/cgroup"
mount --rbind /dev "$root/dev"
mount --make-rslave "$root/dev" # unmounting it must not unmount the host's /dev/pts and /dev/shm
mount -t tmpfs tmpfs "$root/run"
mkdir -p "$root/run/systemd/resolve"
cp -L /etc/resolv.conf "$root/run/systemd/resolve/stub-resolv.conf"
# Packages start no service; `systemctl` starts this build's own Docker daemon (it only pulls)
# instead of the VM's.
printf '#!/bin/sh\nexit 101\n' >"$root/usr/sbin/policy-rc.d"
cat >"$root/usr/local/sbin/systemctl" <<'EOF'
#!/bin/sh
# Waits up to a minute for <check>, else prints <log> and fails.
ready() {
  for _ in $(seq 60); do eval "$1" && return 0; sleep 1; done
  cat "$2" >&2
  exit 1
}
case "$*" in
  "enable --now docker")
    /usr/bin/systemctl enable docker
    # The VM's own containerd, where its Docker keeps images: without it, dockerd would start one of
    # its own, keeping them where the VM's Docker doesn't look.
    containerd >/var/log/build-containerd.log 2>&1 &
    echo $! >/run/build-containerd.pid
    ready "[ -S /run/containerd/containerd.sock ]" /var/log/build-containerd.log
    # A bridge of its own: it shares the host's network, whose docker0 `--bridge=none` would delete.
    ip link add dispand-build type bridge
    dockerd --pidfile /run/docker.pid --bridge=dispand-build --iptables=false --ip6tables=false --ip-forward=false \
      --ip-masq=false >/var/log/build-dockerd.log 2>&1 &
    ready "docker info >/dev/null 2>&1" /var/log/build-dockerd.log
    # Installed now: from here it pulls only, the container is made on the VM, with its name.
    printf '#!/bin/sh\n[ "$1" = run ] && exit 0\nexec /usr/bin/docker "$@"\n' >/usr/local/bin/docker
    chmod 0755 /usr/local/bin/docker ;;
  "reload docker") kill -HUP "$(cat /run/docker.pid)" ;;
  *) /usr/bin/systemctl "$@" ;;
esac
EOF
chmod 0755 "$root/usr/sbin/policy-rc.d" "$root/usr/local/sbin/systemctl"

# By its digest when given (the one CI just published), then tagged as the VM runs it.
pull="${digest:+${image%:*}@$digest}"
pull="${pull:-$image}"
chroot "$root" env PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin DISPAND_RUNNER_IMAGE="$pull" bash -s <"$here/../cloud-init.sh"
[ "$pull" = "$image" ] || chroot "$root" /usr/bin/docker tag "$pull" "$image"
# The worker image the runner image names, which its first session (and its sandbox self-test) runs.
worker="$(chroot "$root" docker image inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$image" | sed -n 's/^DISPAND_WORKER_IMAGE=//p')"
chroot "$root" docker pull -q "$worker"
# cloud-init.sh runs this runner image, the one pulled, until pairing names the server's.
mkdir -p "$root/etc/dispand-runner"
printf '%s\n' "$image" >"$root/etc/dispand-runner/image"
stop_daemons

rm "$root/usr/sbin/policy-rc.d" "$root/usr/local/sbin/systemctl" "$root/usr/local/bin/docker"
chroot "$root" apt-get clean
cp "$here/sshd.conf" "$root/etc/ssh/sshd_config.d/10-dispand-runner.conf"
chroot "$root" passwd -q -l admin
chroot "$root" cloud-init clean --logs
# systemd makes the VM's own on first boot.
printf 'uninitialized\n' >"$root/etc/machine-id"
rm -rf "$root"/etc/ssh/ssh_host_* "$root/var/lib/systemd/random-seed" "$root/var/lib/systemd/credential.secret" \
  "$root/var/lib/docker/engine-id" "$root/var/lib/docker/network"
[ -L "$root/var/lib/dbus/machine-id" ] || rm -f "$root/var/lib/dbus/machine-id"
rm -rf "$root"/var/lib/apt/lists/* "$root"/var/cache/apt/*.bin "$root"/tmp/* "$root"/var/tmp/* \
  "$root"/var/log/journal/* "$root"/root/.bash_history "$root"/home/*/.bash_history
find "$root/var/log" -type f -delete
# Free blocks go back to the sparse file, so they weigh nothing pushed.
fstrim "$root"
umount -R "$root"
losetup -d "$loop"
loop=

"$here/check-tart.sh" "$work/disk.img"
# Tart's layout of the disk: its parts, with their annotations, for push-tart.sh.
python3 "$here/tart-oci.py" pack "$work/disk.img" "$out" >/dev/null
