# Runner VM images

Each release has two VM images of a runner, built by `build.sh`: `runner.qcow2` (KVM
hypervisors) and `runner.ova` (ESXi, Synology Virtual Machine Manager). Both are Ubuntu 24.04
(x64) with `../cloud-init.sh` as a run-once cloud-init script: on first boot it installs Docker
and gVisor and starts the supervisor, which waits for pairing. Give the VM 2 vCPUs, 4 GiB of
memory, its 20 GiB disk and a network with Internet access.

The images hold no user and no credential, and SSH refuses passwords. You give your SSH key
through cloud-init when you create the VM:

- **KVM hypervisors with a cloud-init drive**: import `runner.qcow2` as the VM's disk, add a
  cloud-init drive, and set a user and your SSH public key on it. To pin a runner image rather than
  run `latest` (pairing names the one built from your Dispand's commit), give the drive the whole
  `user-data` below as custom user data instead: custom user data replaces the user and key the
  drive would set.
- **ESXi, Synology Virtual Machine Manager and others**: deploy `runner.ova` (or import
  `runner.qcow2`), then attach a seed ISO as the CD-ROM. Make it from a `user-data` file:

  ```yaml
  #cloud-config
  users:
    - name: dispand
      sudo: ALL=(ALL) NOPASSWD:ALL
      ssh_authorized_keys: ["ssh-ed25519 AAAA... you@example.com"]
  # Only to pin a runner image: `latest` without it.
  write_files:
    - path: /etc/dispand-runner/image
      content: ghcr.io/polystartup/dispand-runner:sha-<commit>
  ```

  with `printf 'instance-id: dispand-runner\n' > meta-data` and
  `cloud-localds seed.iso user-data meta-data` (from `cloud-image-utils`).

Without a cloud-init source, the VM doesn't set itself up. Once it is up
(`cloud-init status --wait` tells when it's done), sign in over SSH and follow
[the pairing step](../../../docs/user/runners/add.md#what-the-pair-command-does).

CI boots `runner.qcow2` under QEMU on every change (`boot-check.sh`): `runsc` is registered,
the supervisor waits for pairing, and SSH refuses passwords.

## The Tart image (Macs with Apple silicon)

`npx dispand runner` makes a Tart VM from `ghcr.io/polystartup/dispand-runner-vm`: Tart's ARM64
Ubuntu image with `../cloud-init.sh` already run in it up to the runner's container, so Docker,
gVisor, the runner image and the worker image it names are in it. The installer clones it, runs
`cloud-init.sh` again (it only makes the container), pairs, then offers to move the runner to the
image its Dispand names. An installer release clones its own release's image, by digest; when that image
can't be had, it installs on Tart's plain Ubuntu image instead.

`runner-images.yml` builds it after the runner images, on GitHub's Linux ARM64 runners, and
pushes it with the runner image's tags (`latest` and `sha-<commit>` from `main`, `<version>` and
`sha-<commit>` for a release), with signed build provenance (`gh attestation verify
oci://ghcr.io/polystartup/dispand-runner-vm:<tag> -R polystartup/dispand`); untagged versions are
deleted. No VM is booted to build it, so no virtualization is needed:

- `build-tart.sh <runner image> <out dir>` (root, Linux ARM64; `oras`, `python3-lz4`) unpacks the
  base image's disk, runs `cloud-init.sh` in a chroot with the build's own Docker daemon (pull
  only), then removes what each VM must make its own: SSH host keys, the machine ID, cloud-init's
  state (it runs again at first boot), the random seed, Docker's engine ID, logs. It locks the
  base image's `admin` password and adds `sshd.conf`. It ends with `check-tart.sh`, then writes the
  disk in Tart's compressed parts (`tart-oci.py`).
- `check-tart.sh <disk.img>` checks that disk: the runner's software is in it, and no host key,
  machine ID, password, SSH key, pairing or shell history is.
- `push-tart.sh <dir> <repository>:<tag>[,<tag>...]` pushes those files the way `tart push` lays
  them out. CI runs it in a job of its own, the only one with the token that publishes: the build
  runs package scripts as root, with no publishing rights.

Pull requests that change these files build the image and check its disk
(`deploy-runner-images.yml`), without pushing it. To try one on a Mac, push it to a local
registry (`docker run -d -p 5000:5000 registry:2`, `push-tart.sh <dir>
localhost:5000/dispand-runner-vm:test --plain-http` on the registry's host) and `tart clone --insecure
<host>:5000/dispand-runner-vm:test dispand-test-vm`.
