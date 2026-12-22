#!/usr/bin/env bash
# Checks the disk build-tart.sh made: the runner's software is in it, and nothing a VM must make its
# own is (SSH host keys, machine id, cloud-init's state, random seed, Docker's engine id, a pairing,
# a password, an SSH key, shell history). Run it as root on Linux. Usage: check-tart.sh <disk.img>
set -euo pipefail
root="$(mktemp -d)"
loop="$(losetup -frP --show "$1")"
trap 'umount "$root"; losetup -d "$loop"; rmdir "$root"' EXIT
mount -o ro,noload "${loop}p1" "$root"
fail=0
bad() { echo "check-tart: $*" >&2; fail=1; }

[ -e "$root/usr/local/bin/docker" ] && bad "the build's docker shim is left"
for f in usr/bin/docker usr/bin/runsc etc/dispand-runner/image etc/ssh/sshd_config.d/10-dispand-runner.conf; do
  [ -e "$root/$f" ] || bad "missing $f"
done
grep -q '"runsc"' "$root/etc/docker/daemon.json" || bad "gVisor isn't Docker's runtime"
# The images where the VM's Docker looks: its system containerd's store, not a daemon's own.
[ -n "$(ls -A "$root/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots" 2>/dev/null)" ] || bad "no image in containerd's store"
[ -e "$root/var/lib/docker/containerd" ] && bad "images in dockerd's own containerd, which the VM's Docker doesn't read"
[ -L "$root/etc/systemd/system/multi-user.target.wants/docker.service" ] || bad "Docker doesn't start at boot"
grep -qx 'PasswordAuthentication no' "$root/etc/ssh/sshd_config.d/10-dispand-runner.conf" || bad "SSH takes passwords"

for f in "$root"/etc/ssh/ssh_host_* "$root"/var/lib/systemd/{random-seed,credential.secret} "$root"/var/lib/docker/engine-id \
  "$root"/var/lib/cloud/instance "$root"/var/lib/docker/volumes/dispand-runner "$root"/root/.bash_history "$root"/home/*/.bash_history; do
  [ -e "$f" ] && bad "left in the image: ${f#"$root"}"
done
id="$(cat "$root/etc/machine-id" 2>/dev/null || true)"
[ -z "$id" ] || [ "$id" = uninitialized ] || bad "a machine id: $id"
[ -e "$root/var/lib/dbus/machine-id" ] && [ ! -L "$root/var/lib/dbus/machine-id" ] && bad "a D-Bus machine id"
# No account can sign in with a password, and no SSH key is let in.
users="$(awk -F: '$2 !~ /^[!*]/ { print $1 }' "$root/etc/shadow")"
[ -z "$users" ] || bad "a password for: $users"
keys="$(find "$root/root" "$root/home" -name authorized_keys -size +0)"
[ -z "$keys" ] || bad "an SSH key in: $keys"
exit "$fail"
