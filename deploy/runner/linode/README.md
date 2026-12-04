# A runner on Linode (Akamai Cloud)

A Linode (Ubuntu 24.04 LTS, x86/64) that runs [`../cloud-init.sh`](../cloud-init.sh) as its user
data, behind a Cloud Firewall that drops everything inbound but SSH from the addresses you give.
The runner connects out to Dispand, so nothing else is open.

- No identity: a Linode has no role or token of its own, and its metadata service holds no
  credential.
- Nothing but your SSH key signs in, as root. A root password is optional: set one only if you want
  the Weblish console.

Linode has no link that creates a Linode with user data: you paste it in the form, or give it to
`linode-cli`. The only prefilled form is a public StackScript's, which would live on a Linode account
rather than in this repository, can't be made private or deleted once public, and shows its
publisher's username. Its Marketplace documents no way for a vendor to submit an app today.

## Launch it

In [Cloud Manager](https://cloud.linode.com/):

1. Create the firewall first (the one the Linode form can create has no rules): **Firewalls**,
   **Create Firewall**, **Custom Firewall**, inbound policy **Drop**, outbound **Accept**. Then on
   its **Rules**, **Add an Inbound Rule**: TCP, port 22, sources your addresses (`<address>/32`),
   action **Accept**, and **Save Changes**. Don't use the **Public** template: it lets SSH and ICMP
   in from anywhere.
2. [Create a Linode](https://cloud.linode.com/linodes/create): **Ubuntu 24.04 LTS**, a region,
   **Shared CPU**, **Linode 4 GB** (2 vCPUs), and your SSH key.
3. Expand **Add User Data** and paste these lines, with the runner image Dispand names when you add
   a runner (built from its own commit):

   ```sh
   #!/bin/bash
   set -euo pipefail
   curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/main/deploy/runner/cloud-init.sh | DISPAND_RUNNER_IMAGE=<image> bash
   ```

   Or paste `cloud-init.sh` itself, which runs `latest`.
4. Under the networking options, pick the firewall of step 1 (**Public Interface Firewall** or
   **Assign Firewall**, depending on the account's interfaces), then **Create Linode**.

Or with [`linode-cli`](https://techdocs.akamai.com/cloud-computing/docs/getting-started-with-the-linode-cli),
signed in to your account (`linode-cli regions list` gives the regions), with the lines above saved
as `user-data.sh`:

```sh
fw="$(linode-cli firewalls create --label dispand-runner --rules.inbound_policy DROP --rules.outbound_policy ACCEPT \
  --rules.inbound '[{"label":"ssh","protocol":"TCP","ports":"22","addresses":{"ipv4":["<address>/32"]},"action":"ACCEPT"}]' \
  --text --no-headers --format id)"
linode-cli linodes create --label dispand-runner --region <region> --type g6-standard-2 --image linode/ubuntu24.04 \
  --authorized_keys "$(cat ~/.ssh/id_ed25519.pub)" --interface_generation linode \
  --interfaces "[{\"public\":{},\"firewall_id\":$fw}]" \
  --metadata.user_data "$(base64 < user-data.sh | tr -d '\n')"
```

On an account that allows only configuration profile interfaces, replace the two interface flags
with `--interface_generation legacy_config --firewall_id "$fw"`.

## Pair it

Once the Linode is up (cloud-init takes a few minutes, `cloud-init status --wait` tells when it's
done), sign in with `ssh root@<Linode address>` and follow [the pairing step](../README.md#pair-it)
(as root, without `sudo`).

Remove it: delete the Linode and its firewall, then revoke the runner in Dispand.
