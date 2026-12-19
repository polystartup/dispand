---
title: Oracle Cloud
description: Deploy a Dispand runner on Oracle Cloud with the Resource Manager stack button or the OCI CLI, as one Ubuntu instance in its own VCN with SSH only.
sidebar:
  order: 8
---

The Oracle Cloud target is a Resource Manager stack (Terraform). It creates one Canonical Ubuntu 24.04 instance that runs `cloud-init.sh` as its user data, in a VCN of its own. The VCN's only security list lets SSH in from the addresses you give, plus the ICMP messages Path MTU Discovery needs. The runner connects out to Dispand, so nothing else is open.

Choose **Add runner** as [Add a runner](add.md) describes, and under **1. Set up a machine**, pick **Oracle Cloud**.

- No dynamic group and no policy: the instance gets no permissions. Oracle still gives every instance a certificate that can list the tenancy's compartments (their names, descriptions and tags), and nothing removes it. The workers cannot reach the metadata service that serves it, because they refuse `169.254.0.0/16`. Only the supervisor could, and it is root on the machine anyway.
- No secret variable. You give your SSH public key, and the user data holds no secret.

## Launch it

1. On the sheet, choose **Deploy to Oracle Cloud** and sign in. It opens Resource Manager with this Dispand's stack, a zip of `main.tf`, the stack's form and `cloud-init.sh`.
2. Name the stack, pick its compartment, keep Terraform 1.5.x, and choose **Next**.
3. Fill in the form:

   | Field | What to give | Default |
   | --- | --- | --- |
   | **SSH public key** | The key you sign in with. Required. | none |
   | **Addresses allowed to reach SSH** | Yours, as `<address>/32`. Required. | none |
   | **Runner image** | The runner image the sheet names, built from your Dispand's own commit. It must be an image reference, such as `ghcr.io/polystartup/dispand-runner:sha-0123456`. | `ghcr.io/polystartup/dispand-runner:latest` |
   | **Shape** | See below. | `VM.Standard.E5.Flex` |

4. Choose **Next**, keep **Run apply**, and choose **Create**.

The shapes:

- `VM.Standard.E5.Flex`: AMD, amd64, 1 OCPU (2 vCPUs) and 8 GB.
- `VM.Standard.A1.Flex`: Ampere, arm64, 2 OCPUs and 12 GB, within the Always Free allowance (in your home region, where Ampere capacity allows).

An Always Free account can only use the Ampere shape: the AMD one needs a Pay As You Go account, or trial credits, whose resources go when the trial ends unless you upgrade.

### With the OCI CLI

Cloud Shell in the Oracle console has the CLI signed in. Fill in your OCIDs, region and SSH public key in the command the sheet shows under **Or with the OCI CLI, in Cloud Shell, with your OCIDs, region and SSH public key**:

```sh
curl -fsSLO https://raw.githubusercontent.com/polystartup/dispand/<commit>/deploy/runner/oracle/stack.zip &&
stack="$(oci resource-manager stack create --compartment-id <compartment OCID> --config-source stack.zip \
  --terraform-version 1.5.x --display-name dispand-runner --query data.id --raw-output --variables \
  "{\"tenancy_ocid\": \"<tenancy OCID>\", \"compartment_ocid\": \"<compartment OCID>\", \"region\": \"<region>\", \"ssh_public_key\": \"<your SSH public key>\", \"ssh_source_cidr\": \"<address>/32\", \"runner_image\": \"<image>\"}")" &&
oci resource-manager job create-apply-job --stack-id "$stack" --execution-plan-strategy AUTO_APPROVED \
  --wait-for-state SUCCEEDED --wait-for-state FAILED
```

## Pair it

The stack's `ssh` output is the SSH command (`ssh ubuntu@<public IP>`). Cloud-init takes a few minutes: `cloud-init status --wait` tells you when it is done.

Then pair the runner in that SSH session as [Add a runner](add.md#steps) describes: under **2. Pair it** on the sheet, name the runner and choose **Add the runner**, then run the **Pair command** and the **Model key command** it shows (the model key command sets `anthropic`, for Claude Code: for Codex, replace `anthropic` with `openai`, and run it for both when harnesses use both CLIs). The pairing code works once and expires 15 minutes after you choose **Add the runner**. See [Any Linux VM](linux-vm.md) for what the script installs.

## Change it

:::caution[Image and key changes are ignored on purpose]
The stack ignores later changes to the instance's Ubuntu image and to its metadata (the runner image, the SSH key). On an apply, they would replace the boot volume, with the runner's pairing and sign-ins. To update the runner, follow [Update a runner](update.md) on the machine.
:::

To change who can reach SSH, edit the stack's `ssh_source_cidr` and apply, or edit the security list's ingress rule directly.

## Remove it

Run **Destroy** on the stack, delete the stack, then delete the runner in Dispand (see [Manage runners](manage.md)).
