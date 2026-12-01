# A runner on Google Cloud

A Compute Engine VM (Ubuntu 24.04 LTS, x86/64) that runs [`../cloud-init.sh`](../cloud-init.sh)
as its user data, in a VPC network of its own whose only firewall rule lets SSH in from the
addresses you give. The runner connects out to Dispand, so nothing else is open.

- No service account (`--no-service-account --no-scopes`): the VM has no Google Cloud identity to
  lose. Without the flag, it would get the Compute Engine default service account.
- Its own network: the `default` network lets SSH in from anywhere (`default-allow-ssh`). A new
  network lets nothing in until a rule does.
- Project-wide SSH keys blocked: only the key you give at creation signs in.

Google Cloud has no one-click deploy for a repository like this one: **Open in Cloud Shell** with a
repository outside Google's own list opens a temporary environment without your credentials, and
the Cloud Run button runs containers without a Docker socket, which the runner needs to start its
workers. The closest is Cloud Shell, already signed in, where you paste the commands below.

## Launch it

Open [Cloud Shell](https://console.cloud.google.com/?cloudshell=true) in the project to use (or any
shell where `gcloud` is signed in), and run these, with your zone (such as `europe-west1-b`), the
addresses allowed to reach SSH (yours, as `<address>/32`), your SSH public key, and the runner
image Dispand names when you add a runner (built from its own commit):

```sh
printf '%s\n' '#!/usr/bin/env bash' 'set -euo pipefail' \
  'curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/main/deploy/runner/cloud-init.sh | DISPAND_RUNNER_IMAGE=<image> bash' > user-data.sh
gcloud compute networks create dispand-runner --subnet-mode=auto &&
gcloud compute firewall-rules create dispand-runner-ssh --network=dispand-runner --direction=INGRESS \
  --action=ALLOW --rules=tcp:22 --source-ranges=<address>/32 --target-tags=dispand-runner &&
gcloud compute instances create dispand-runner --zone=<zone> --machine-type=e2-medium \
  --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud \
  --network=dispand-runner --tags=dispand-runner --no-service-account --no-scopes --shielded-secure-boot \
  --metadata=block-project-ssh-keys=TRUE,ssh-keys='dispand:<your SSH public key>' \
  --metadata-from-file=user-data=user-data.sh
```

The VM is created only once its network and SSH rule are: a rule left from an earlier run could let
in other addresses. If a step fails, fix it and run the lines from that step on. The user data holds no secret and no server address: anything on the VM can read it from the
metadata server. Cloud Shell asks once to authorize `gcloud`; run
`gcloud services enable compute.googleapis.com` first in a project that never used Compute Engine.

`e2-medium` has 2 vCPUs (shared) and 4 GB of memory. For arm64, use `--machine-type=c4a-standard-2
--boot-disk-type=hyperdisk-balanced --image-family=ubuntu-2404-lts-arm64` instead.

Or in the console: create a VPC network with **Subnet creation mode** set to **Automatic** and none
of the suggested firewall rules, then a firewall rule on it that allows TCP 22 from your addresses
to the target tag `dispand-runner`. Then [create an instance](https://console.cloud.google.com/compute/instancesAdd)
with Ubuntu 24.04 LTS (**OS and storage**), that network and the network tag `dispand-runner`
(**Networking**), no service account, **Turn on Secure Boot**, **Block project-wide SSH keys** and
your SSH key (**Security**), and a metadata item `user-data` with the lines above as its value
(**Advanced**). Don't use the **Startup script** field: it runs at every boot.

## Pair it

Once the VM is up (cloud-init takes a few minutes, `cloud-init status --wait` tells when it's done),
sign in from your own machine with `ssh dispand@<external IP>` (`gcloud compute instances list`
shows it) and follow [the pairing step](../README.md#pair-it). The console's **SSH** button and
Cloud Shell can't reach it: they don't come from your addresses.

In a project that enforces OS Login, the VM ignores the `ssh-keys` metadata: sign in with
`gcloud compute ssh dispand-runner --zone=<zone>` from your machine instead.

Remove it: `gcloud compute instances delete dispand-runner --zone=<zone>`, then
`gcloud compute firewall-rules delete dispand-runner-ssh` and `gcloud compute networks delete dispand-runner`,
and revoke the runner in Dispand.
