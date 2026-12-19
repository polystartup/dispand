---
title: DigitalOcean
description: Create a Dispand runner on a DigitalOcean Droplet with the control panel or doctl, an Ubuntu 24.04 Droplet whose user data runs cloud-init.sh.
sidebar:
  order: 9
---

The DigitalOcean target is a Droplet (Ubuntu 24.04, x64) that runs `cloud-init.sh` as its user data. The runner connects out to Dispand, so nothing needs to be open but SSH.

Choose **Add runner** as [Add a runner](add.md) describes, and under **1. Set up a machine**, pick **DigitalOcean**.

:::note[Why there is no deploy button]
DigitalOcean has no link that creates a Droplet with user data. Its "Deploy to DigitalOcean" button only creates App Platform apps, which cannot run the runner: it needs a Docker socket to start its workers. You paste the user data in the Droplet form, or give it to `doctl`.
:::

## Launch it

On the sheet, choose **Open the Droplet form**, then in the control panel:

1. Choose a region.
2. Under **Choose an image**, **OS**: Ubuntu, 24.04 (LTS) x64.
3. Choose a plan with at least 2 vCPUs and 4 GB of memory, such as **Basic**, **Regular**, 2 vCPUs / 4 GB.
4. Under **Authentication**, choose your SSH key.
5. Under **Additional Options**, turn on **Startup scripts** and paste the **User data** the sheet shows, with your runner image filled in:

   ```sh
   #!/usr/bin/env bash
   set -euo pipefail
   curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/<commit>/deploy/runner/cloud-init.sh | DISPAND_RUNNER_IMAGE=<image> bash
   ```

   Keep the `DISPAND_RUNNER_IMAGE` value: without it the script runs `latest`, which can be ahead of your Dispand.
6. Choose **Create Droplet**.

### With doctl

Signed in to your account (`doctl compute ssh-key list` gives your key's ID, `doctl compute region list` the regions), with the lines above saved as `user-data.sh`:

```sh
doctl compute droplet create dispand-runner --image ubuntu-24-04-x64 --size s-2vcpu-4gb --region <region> \
  --ssh-keys <key id> --user-data-file user-data.sh --wait
```

:::caution[Add a firewall]
A new Droplet has no firewall. To keep SSH to your own addresses, add a [Cloud Firewall](https://docs.digitalocean.com/products/networking/firewalls/) that allows inbound SSH from them only.
:::

## Pair it

Cloud-init takes a few minutes: `cloud-init status --wait` tells you when it is done. Sign in with `ssh root@<droplet address>` or the Droplet Console.

Then pair the runner in that session as [Add a runner](add.md#steps) describes: under **2. Pair it** on the sheet, name the runner and choose **Add the runner**, then run the **Pair command** and the **Model key command** it shows (the model key command sets `anthropic`, for Claude Code: for Codex, replace `anthropic` with `openai`, and run it for both when harnesses use both CLIs), without their `sudo`: you are root. The pairing code works once and expires 15 minutes after you choose **Add the runner**. See [Any Linux VM](linux-vm.md) for what the script installs.

## Remove it

Destroy the Droplet, then delete the runner in Dispand (see [Manage runners](manage.md)).
