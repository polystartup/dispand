---
title: Google Cloud
description: Create a Dispand runner on Google Cloud from Cloud Shell, as a Compute Engine VM in its own network with SSH only and no service account.
sidebar:
  order: 7
---

The Google Cloud target is a set of `gcloud` commands that you paste in Cloud Shell. They create a Compute Engine VM (Ubuntu 24.04 LTS, x86/64, `e2-medium`: 2 shared vCPUs and 4 GB of memory) that runs `cloud-init.sh` as its user data. The VM sits in a VPC network of its own, whose only firewall rule lets SSH in from the addresses you give. The runner connects out to Dispand.

Choose **Add runner** as [Add a runner](add.md) describes, and under **1. Set up a machine**, pick **Google Cloud**.

- No service account (`--no-service-account --no-scopes`): the VM has no Google Cloud identity to lose. Without the flags, it would get the Compute Engine default service account.
- Its own network: the `default` network lets SSH in from anywhere. A new network lets nothing in until a rule does.
- Project-wide SSH keys are blocked: only the key you give at creation signs in.

:::note[Why there is no deploy button]
Open in Cloud Shell, with a repository outside Google's own list, opens a temporary environment without your credentials. The Cloud Run button runs containers without a Docker socket, which the runner needs to start its workers. The closest is Cloud Shell, already signed in, where you paste the commands.
:::

## Launch it

1. On the sheet, choose **Open Cloud Shell**, in the project to use (or use any shell where `gcloud` is signed in). Cloud Shell asks once to authorize `gcloud`. In a project that never used Compute Engine, run `gcloud services enable compute.googleapis.com` first.
2. Copy the commands under **Commands to run in Cloud Shell** and fill in:
   - `<zone>`, such as `europe-west1-b`.
   - `<address>/32`, the addresses allowed to reach SSH (yours).
   - `<your SSH public key>`.

   The sheet already holds your runner image. The commands are:

   ```sh
   cat > user-data.sh <<'EOF'
   #!/usr/bin/env bash
   set -euo pipefail
   curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/<commit>/deploy/runner/cloud-init.sh | DISPAND_RUNNER_IMAGE=<image> bash
   EOF
   gcloud compute networks create dispand-runner --subnet-mode=auto &&
   gcloud compute firewall-rules create dispand-runner-ssh --network=dispand-runner --direction=INGRESS \
     --action=ALLOW --rules=tcp:22 --source-ranges=<address>/32 --target-tags=dispand-runner &&
   gcloud compute instances create dispand-runner --zone=<zone> --machine-type=e2-medium \
     --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud \
     --network=dispand-runner --tags=dispand-runner --no-service-account --no-scopes --shielded-secure-boot \
     --metadata=block-project-ssh-keys=TRUE,ssh-keys='dispand:<your SSH public key>' \
     --metadata-from-file=user-data=user-data.sh
   ```

The VM is created only once its network and SSH rule exist: a rule left from an earlier run could let in other addresses. If a step fails, fix the cause and run the lines from that step on. The user data holds no secret and no server address, since anything on the VM can read it from the metadata server.

For arm64, use `--machine-type=c4a-standard-2 --boot-disk-type=hyperdisk-balanced --image-family=ubuntu-2404-lts-arm64` instead.

### In the console

1. Create a VPC network with **Subnet creation mode** set to **Automatic** and none of the suggested firewall rules.
2. On it, create a firewall rule that allows TCP 22 from your addresses to the target tag `dispand-runner`.
3. [Create an instance](https://console.cloud.google.com/compute/instancesAdd) with:
   - Ubuntu 24.04 LTS (**OS and storage**);
   - that network and the network tag `dispand-runner` (**Networking**);
   - no service account;
   - **Turn on Secure Boot**, **Block project-wide SSH keys** and your SSH key (**Security**);
   - a metadata item `user-data` whose value is the lines of `user-data.sh` above (**Advanced**).

:::caution[Use user-data, not Startup script]
Do not use the **Startup script** field. It runs at every boot.
:::

## Pair it

Cloud-init takes a few minutes: `cloud-init status --wait` tells you when it is done. `gcloud compute instances list` shows the VM's external IP.

Sign in from your own machine with `ssh dispand@<external IP>`. The console's **SSH** button and Cloud Shell cannot reach the VM, because they do not come from your addresses. In a project that enforces OS Login, the VM ignores the `ssh-keys` metadata: use `gcloud compute ssh dispand-runner --zone=<zone>` from your machine instead.

Then pair the runner in that SSH session as [Add a runner](add.md#steps) describes: under **2. Pair it** on the sheet, name the runner and choose **Add the runner**, then run the **Pair command** and the **Model key command** it shows (the model key command sets `anthropic`, for Claude Code: for Codex, replace `anthropic` with `openai`, and run it for both when harnesses use both CLIs). The pairing code works once and expires 15 minutes after you choose **Add the runner**. See [Any Linux VM](linux-vm.md) for what the script installs.

## Remove it

```sh
gcloud compute instances delete dispand-runner --zone=<zone>
gcloud compute firewall-rules delete dispand-runner-ssh
gcloud compute networks delete dispand-runner
```

Then delete the runner in Dispand (see [Manage runners](manage.md)).
