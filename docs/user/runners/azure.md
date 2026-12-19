---
title: Azure
description: Deploy a Dispand runner on Azure with the Deploy to Azure button or the Azure CLI, as one Ubuntu VM with SSH only and no managed identity.
sidebar:
  order: 6
---

The Azure target is a Bicep template, compiled to an ARM template. It creates one Ubuntu 24.04 VM (x64, 30 GB StandardSSD disk) that runs `cloud-init.sh` as its custom data with the runner image you give. It sits in its own virtual network, behind a network security group that opens SSH to the addresses you give and nothing else. The runner connects out to Dispand.

Choose **Add runner** as [Add a runner](add.md) describes, and under **1. Set up a machine**, pick **Azure**.

- No managed identity: the VM has no Azure identity to lose.
- No secret parameter. You give your SSH public key, and password sign-in is off.

## Launch it

1. On the sheet, choose **Deploy to Azure**. It opens the Azure portal's custom deployment page for this Dispand's template.
2. Pick a resource group. A new one keeps the runner apart.
3. Fill in the parameters, then create the deployment.

| Parameter | What to give | Default |
| --- | --- | --- |
| `sshPublicKey` | Your SSH public key (`ssh-ed25519` or `ssh-rsa ...`). Required. | none |
| `sshSourceAddress` | The addresses allowed to reach SSH, yours as `<address>/32`. Required. | none |
| `runnerImage` | The runner image the sheet names (**Runner image**), built from your Dispand's own commit, 1 to 200 characters. | `ghcr.io/polystartup/dispand-runner:latest` |
| `vmSize` | The VM size (x64). | `Standard_B2ls_v2` |
| `adminUsername` | The user you sign in as. | `dispand` |
| `location` | Where to create it. | the resource group's location |

Or with the Azure CLI, from `deploy/runner/azure` in a clone of the repository at your Dispand's commit (`main.bicep` reads `../cloud-init.sh`):

```sh
az deployment group create --resource-group <group> --template-file main.bicep \
  --parameters sshPublicKey="$(cat ~/.ssh/id_ed25519.pub)" sshSourceAddress=<address>/32 runnerImage=<image>
```

## Pair it

The deployment's `ssh` output is the SSH command (`ssh dispand@<public IP>`). The public IP is static. Cloud-init takes a few minutes: `cloud-init status --wait` tells you when it is done.

Then pair the runner in that SSH session as [Add a runner](add.md#steps) describes: under **2. Pair it** on the sheet, name the runner and choose **Add the runner**, then run the **Pair command** and the **Model key command** it shows (the model key command sets `anthropic`, for Claude Code: for Codex, replace `anthropic` with `openai`, and run it for both when harnesses use both CLIs). The pairing code works once and expires 15 minutes after you choose **Add the runner**. See [Any Linux VM](linux-vm.md) for what the script installs.

## Remove it

Delete the resource group you created for it, if it holds only this runner. If you chose an existing group, delete only the runner's resources (the VM, its disk, network interface, public IP, network security group and virtual network), because deleting the group deletes everything in it. Then delete the runner in Dispand (see [Manage runners](manage.md)).
