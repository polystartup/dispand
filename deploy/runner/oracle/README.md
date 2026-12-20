# A runner on Oracle Cloud

[![Deploy to Oracle Cloud](https://oci-resourcemanager-plugin.plugins.oci.oraclecloud.com/latest/deploy-to-oracle-cloud.svg)](https://cloud.oracle.com/resourcemanager/stacks/create?zipUrl=https://github.com/polystartup/dispand/raw/main/deploy/runner/oracle/stack.zip)

`main.tf` is a Resource Manager stack (Terraform): one Canonical Ubuntu 24.04 instance that runs
`../cloud-init.sh` as its user data, in a VCN of its own whose only security list lets SSH in from
the addresses you give (and the ICMP messages Path MTU Discovery needs). The runner connects out to
Dispand, so nothing else is open.

The button deploys `stack.zip`, which holds `main.tf`, `schema.yaml` (the stack's form) and
`cloud-init.sh` at its root: Resource Manager takes a zip, not a folder. CI checks that it holds
exactly these files, unchanged. After changing one of them, rebuild it:
`rm stack.zip && zip -X -j stack.zip main.tf schema.yaml ../cloud-init.sh`.

- No dynamic group and no policy: the instance gets no permissions. Oracle still gives every
  instance a certificate that can list the tenancy's compartments (their names, descriptions and
  tags), and nothing removes it. The workers can't reach the metadata service that serves it (they
  refuse `169.254.0.0/16`); only the supervisor could, which is root on the machine anyway.
- No secret variable. You give your SSH public key, and the user data holds no secret.

## Launch it

Choose the button above and sign in. Name the stack, pick its compartment, keep Terraform 1.5.x,
and choose **Next**. Give your SSH public key, the addresses allowed to reach SSH (yours, as
`<address>/32`), a runner image to pin if you want one (`latest` by default: pairing names the image
built from your Dispand's commit), and a shape:

- **VM.Standard.E5.Flex** (the default): AMD, amd64, 1 OCPU (2 vCPUs) and 8 GB.
- **VM.Standard.A1.Flex**: Ampere, arm64, 2 OCPUs and 12 GB, within the Always Free allowance (in
  your home region, where Ampere capacity allows).

An Always Free account can only use the Ampere shape: the AMD one needs a Pay As You Go account (or
trial credits, whose resources go when the trial ends unless you upgrade).

Then **Next**, keep **Run apply**, and **Create**.

Or with the OCI CLI (the console's Cloud Shell has it signed in), with your OCIDs, region and SSH
public key filled in:

```sh
curl -fsSLO https://github.com/polystartup/dispand/raw/main/deploy/runner/oracle/stack.zip
stack="$(oci resource-manager stack create --compartment-id <compartment OCID> --config-source stack.zip \
  --terraform-version 1.5.x --display-name dispand-runner --query data.id --raw-output --variables \
  "{\"tenancy_ocid\": \"<tenancy OCID>\", \"compartment_ocid\": \"<compartment OCID>\", \"region\": \"<region>\", \"ssh_public_key\": \"<your SSH public key>\", \"ssh_source_cidr\": \"<address>/32\", \"runner_image\": \"<image>\"}")"
oci resource-manager job create-apply-job --stack-id "$stack" --execution-plan-strategy AUTO_APPROVED \
  --wait-for-state SUCCEEDED --wait-for-state FAILED
```

## Pair it

The stack's `ssh` output is the SSH command (`ssh ubuntu@<public IP>`). Once the instance is up
(cloud-init takes a few minutes, `cloud-init status --wait` tells when it's done), sign in and follow
[the pairing step](../README.md#pair-it).

## Change it

The stack ignores later changes to the image and the metadata (the runner image, the SSH key): on
an apply, they would replace the boot volume, with the runner's pairing and sign-ins. Update the
runner on the machine, as Harnesses › Runners shows. To change who can reach SSH, edit the stack's
`ssh_source_cidr` and apply, or the security list's ingress rule directly.

Remove it: run **Destroy** on the stack, delete the stack, then revoke the runner in Dispand.
