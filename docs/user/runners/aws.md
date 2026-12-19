---
title: AWS
description: Launch a Dispand runner on AWS with a CloudFormation template that creates one Ubuntu EC2 instance, an SSH-only security group and no instance role.
sidebar:
  order: 5
---

The AWS target is a CloudFormation template, `runner.yaml`. It creates one Ubuntu 24.04 EC2 instance (amd64 by default, 30 GiB encrypted gp3 disk, named `dispand-runner`) that runs `cloud-init.sh` as its user data with the runner image you give. It also creates a security group that opens SSH to the addresses you give and nothing else. The runner connects out to Dispand.

Choose **Add runner** as [Add a runner](add.md) describes, and under **1. Set up a machine**, pick **AWS**.

What the template does for safety:

- IMDSv2 only, with a hop limit of 1, so containers cannot reach the metadata service.
- No instance role: the instance has no AWS identity to lose.
- No secret parameter. The key pair is named, never uploaded, and the user data holds no secret.

The template uses the region's default VPC and subnet, which must assign public IPv4 addresses.

## Launch it

There is no one-click Launch Stack link: it needs the template hosted on Amazon S3, and Dispand doesn't host it there. The sheet gives a **Download runner.yaml** link instead.

In the CloudFormation console:

1. Choose **Create stack**, then **Upload a template file**, and pick `runner.yaml`.
2. Fill in the parameters.
3. Create the stack.

| Parameter | What to give | Default |
| --- | --- | --- |
| `KeyName` | The EC2 key pair to sign in over SSH with. Required. | none |
| `SshCidr` | The addresses allowed to reach SSH, yours as `<address>/32`. Required, in the form `a.b.c.d/n`. | none |
| `RunnerImage` | The runner image the sheet names (**Runner image**), built from your Dispand's own commit. | `ghcr.io/polystartup/dispand-runner:latest` |
| `InstanceType` | The instance type. | `t3.medium` |
| `ImageId` | Ubuntu 24.04 LTS, read from Canonical's public parameter. | the amd64 parameter |

For an arm64 (Graviton) instance such as `t4g.medium`, also set `ImageId` to `/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id`.

`RunnerImage` must be an image reference such as `ghcr.io/polystartup/dispand-runner:sha-0123456`. Any other value is refused.

Or with the AWS CLI, using the command the sheet shows under **Or with the AWS CLI**:

```sh
curl -fsSLO https://raw.githubusercontent.com/polystartup/dispand/<commit>/deploy/runner/aws/runner.yaml &&
aws cloudformation create-stack --stack-name dispand-runner --template-body file://runner.yaml \
  --parameters ParameterKey=KeyName,ParameterValue=<key pair> ParameterKey=SshCidr,ParameterValue=<address>/32 \
    ParameterKey=RunnerImage,ParameterValue=<image>
```

## Pair it

The stack's `Pair` output is the SSH command (`ssh ubuntu@<public IP>`); `PublicIp` is the instance's address. Cloud-init takes a few minutes: `cloud-init status --wait` tells you when it is done.

Then pair the runner in that SSH session as [Add a runner](add.md#steps) describes: under **2. Pair it** on the sheet, name the runner and choose **Add the runner**, then run the **Pair command** and the **Model key command** it shows (the model key command sets `anthropic`, for Claude Code: for Codex, replace `anthropic` with `openai`, and run it for both when harnesses use both CLIs). The pairing code works once and expires 15 minutes after you choose **Add the runner**. See [Any Linux VM](linux-vm.md) for what the script installs.

## Change it

:::caution[Do not update the stack]
Updating the stack makes CloudFormation look up Canonical's current Ubuntu image again, and a newer image replaces the instance, with the runner's pairing and CLI logins. To update the runner itself, follow [Update a runner](update.md) on the machine.
:::

To change who can reach SSH, edit the inbound rules of the stack's security group directly.

## Remove it

Delete the stack, then delete the runner in Dispand (see [Manage runners](manage.md)).
