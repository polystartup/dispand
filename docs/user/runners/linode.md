---
title: Linode
description: Create a Dispand runner on Linode (Akamai Cloud) with Cloud Manager or linode-cli, on Ubuntu 24.04 behind an SSH-only Cloud Firewall.
sidebar:
  order: 10
---

The Linode target is a Linode (Ubuntu 24.04 LTS, x86/64) that runs `cloud-init.sh` as its user data, behind a Cloud Firewall that drops everything inbound but SSH from the addresses you give. The runner connects out to Dispand, so nothing else is open.

Choose **Add runner** as [Add a runner](add.md) describes, and under **1. Set up a machine**, pick **Linode**.

- No identity: a Linode has no role or token of its own, and its metadata service holds no credential.
- Only your SSH key signs in, as root. A root password is optional: set one only if you want the Weblish console.

:::note[Why there is no deploy button]
Linode has no link that creates a Linode with user data, so you paste the user data in the form or give it to `linode-cli`.
:::

## Launch it

On the sheet, choose **Open the Linode form**. In [Cloud Manager](https://cloud.linode.com/):

1. Create the firewall first, because the one the Linode form can create has no rules. Choose **Firewalls**, **Create Firewall**, **Custom Firewall**, inbound policy **Drop**, outbound **Accept**. Then on its **Rules**, choose **Add an Inbound Rule**: TCP, port 22, sources your addresses (`<address>/32`), action **Accept**, and **Save Changes**. Do not use the **Public** template: it lets SSH and ICMP in from anywhere.
2. [Create a Linode](https://cloud.linode.com/linodes/create): **Ubuntu 24.04 LTS**, a region, **Shared CPU**, **Linode 4 GB** (2 vCPUs), and your SSH key.
3. Expand **Add User Data** and paste the **User data** the sheet shows, with your runner image filled in:

   ```sh
   #!/bin/bash
   set -euo pipefail
   curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/<commit>/deploy/runner/cloud-init.sh | DISPAND_RUNNER_IMAGE=<image> bash
   ```

   Keep the `DISPAND_RUNNER_IMAGE` value: without it the script runs `latest`, which can be ahead of your Dispand.
4. Under the networking options, pick the firewall of step 1 (**Public Interface Firewall** or **Assign Firewall**, depending on the account's interfaces), then choose **Create Linode**.

### With linode-cli

Signed in to your account (`linode-cli regions list` gives the regions), with the user data saved as `user-data.sh`:

```sh
fw="$(linode-cli firewalls create --label dispand-runner --rules.inbound_policy DROP --rules.outbound_policy ACCEPT \
  --rules.inbound '[{"label":"ssh","protocol":"TCP","ports":"22","addresses":{"ipv4":["<address>/32"]},"action":"ACCEPT"}]' \
  --text --no-headers --format id)"
linode-cli linodes create --label dispand-runner --region <region> --type g6-standard-2 --image linode/ubuntu24.04 \
  --authorized_keys "$(cat ~/.ssh/id_ed25519.pub)" --interface_generation linode \
  --interfaces "[{\"public\":{},\"firewall_id\":$fw}]" \
  --metadata.user_data "$(base64 < user-data.sh | tr -d '\n')"
```

On an account that allows only configuration profile interfaces, replace the two interface flags with `--interface_generation legacy_config --firewall_id "$fw"`.

## Pair it

Cloud-init takes a few minutes: `cloud-init status --wait` tells you when it is done. Sign in with `ssh root@<Linode address>`.

Then pair the runner in that session as [Add a runner](add.md#steps) describes: under **2. Pair it** on the sheet, name the runner and choose **Add the runner**, then run the **Pair command** and the **Model key command** it shows (the model key command sets `anthropic`, for Claude Code: for Codex, replace `anthropic` with `openai`, and run it for both when harnesses use both CLIs), without their `sudo`: you are root. The pairing code works once and expires 15 minutes after you choose **Add the runner**. See [Any Linux VM](linux-vm.md) for what the script installs.

## Remove it

Delete the Linode and its firewall, then delete the runner in Dispand (see [Manage runners](manage.md)).
