# One-click runners

A runner runs Dispand's CLI sessions (Claude Code, Codex) on a machine you control. Here, it is
one container image, `ghcr.io/polystartup/dispand-runner` (the supervisor, see
[`apps/runner/README.md`](../../apps/runner/README.md)), which starts one sandboxed worker per
conversation. Every target below runs that image the same way, from `cloud-init.sh`, in a container
named `dispand-runner`.

The targets: [any Linux VM](#any-cloud-vm-cloud-initsh) (`cloud-init.sh`),
[Docker Compose](compose/README.md) (a home server, a NAS), [AWS](aws/README.md),
[Azure](azure/README.md), [DigitalOcean](digitalocean/README.md), [Google Cloud](gcp/README.md),
[Oracle Cloud](oracle/README.md) and [Linode](linode/README.md). The [VM images](images/README.md)
(qcow2, OVA) join them once a release carries them.

Nothing here holds a secret or your server's address: user data can be read back through the
cloud provider's API, and a link lands in browser history. You pair the runner afterwards, in
an SSH or console session on the machine.

## Any cloud VM: `cloud-init.sh`

Give `cloud-init.sh` as the user data of a Debian or Ubuntu VM (amd64 or arm64), on any provider that
runs cloud-init, or run it as root on such a machine:

```sh
curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/main/deploy/runner/cloud-init.sh | sudo bash
```

It installs Docker (unless the machine has it) and gVisor (`runsc`) from their official
repositories, registers `runsc` with Docker, then starts the supervisor as the
`dispand-runner` container, which restarts always. Its state (pairing, CLI logins, model
keys) is the `dispand-runner` volume. Running the script again changes nothing. At its first
start, the supervisor installs Claude Code from the npm registry onto that volume: no image
holds it (see [`apps/runner/README.md`](../../apps/runner/README.md)).

The supervisor gets the Docker socket, which is root on this machine, and its group, to start
the workers. Nothing else does: the workers never get it. Keep other workloads off this machine.
Workers never reach the machine's own addresses: the supervisor reads them at each check, so an
address the machine gains later is refused too.

### Which image

Run the image Dispand names when you add a runner: the one built from your Dispand's own commit
(`ghcr.io/polystartup/dispand-runner:sha-<its first 7 characters>`). A runner and its server must
speak a protocol your Dispand takes, and `latest` follows `main`, so it can be ahead of your Dispand.
Give the image as `DISPAND_RUNNER_IMAGE`:

```sh
curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/main/deploy/runner/cloud-init.sh | sudo env DISPAND_RUNNER_IMAGE=<image> bash
```

As user data, where nothing can set it, give these lines instead of the script (they hold no
secret and no server address either):

```sh
#!/usr/bin/env bash
set -euo pipefail
curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/main/deploy/runner/cloud-init.sh | DISPAND_RUNNER_IMAGE=<image> bash
```

A machine started from one of the [VM images](images/README.md) reads it from
`/etc/dispand-runner/image`, which its cloud-init seed can write. Without either, the script runs
`latest`. These images are built and pushed only by this repository's workflows on `main` (and
`<version>` on a release), so a tag can't run anything a change to `main` couldn't. The image you
give runs next to the Docker socket: give only one of `ghcr.io/polystartup/dispand-runner`, or an
image you build yourself from it.

## Pair it

In Dispand, add a runner to get a pairing code. Then, in an SSH or console session on the
machine:

```sh
sudo docker exec -it dispand-runner dispand-runner pair --server https://<your Dispand> --root /var/lib/dispand-runner/work
```

It asks for the code (never pass it on the command line). The running supervisor connects as
soon as it is paired, without a restart.

Then set the provider API key the workers use (`anthropic` or `openai`; it asks for the key,
which the supervisor sends on the provider's model operations only and no worker holds), and
restart the runner:

```sh
sudo docker exec -it dispand-runner dispand-runner model-key anthropic
sudo docker restart dispand-runner
```

## Use your own Codex or Claude subscription

Instead of a model key, a person can run their own ChatGPT or Claude subscription on this runner,
for the Codex or Claude Code Jobs they start themselves. It works only under gVisor (`runsc`,
which the script installs). Sign in over SSH or the machine's console, never through Dispand.
For Codex (`--device-auth` shows a code to enter in your own browser):

```sh
sudo docker exec -it dispand-runner dispand-runner sign-in codex -- --device-auth
```

For Claude Code, run `claude setup-token` wherever you can sign in to your Claude subscription,
then paste the token it prints when this asks (never pass it on the command line):

```sh
sudo docker exec -it dispand-runner dispand-runner sign-in claude-code
```

Then, in Dispand, open Harnesses › Runners, choose **Enroll my subscription** on this runner's card, and copy its
challenge. Confirm it on the machine (it asks for the challenge; never pass it on the command line):

```sh
sudo docker exec -it dispand-runner dispand-runner enroll codex   # or: enroll claude-code
```

The login stays in the supervisor's own store: no worker ever holds it, and Dispand only receives
which person, runner and sign-in are bound. Your hand-started Jobs with that CLI on this runner then use your
subscription; schedules, triggers and other people's Jobs use the runner's model key. When the card
says a fresh sign-in is needed, run `sign-in` again, then enroll again. A Claude token has no
renewal: when it expires or you revoke it, make a new one with `claude setup-token`. Update the runner when you
update Dispand: a runner older than personal subscriptions refuses the Jobs placed on one.

## Update or remove it

Update to the image Dispand names (Harnesses › Runners shows it, with the commands, once the runner is out of
date): `sudo docker pull <image> && sudo docker stop -t 30 dispand-runner && sudo docker rm dispand-runner`,
then run `cloud-init.sh` again with that image as `DISPAND_RUNNER_IMAGE`. The volume keeps the
pairing and the model keys.

Remove it: `sudo docker rm -f dispand-runner && sudo docker volume rm dispand-runner`, then
revoke the runner in Dispand.
