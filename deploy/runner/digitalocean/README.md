# A runner on DigitalOcean

A Droplet (Ubuntu 24.04, x64) that runs [`../cloud-init.sh`](../cloud-init.sh) as its user data.
The runner connects out to Dispand, so nothing needs to be open but SSH.

DigitalOcean has no link that creates a Droplet with user data: you paste it in the form, or give
it to `doctl`. Its "Deploy to DigitalOcean" button only creates App Platform apps, which can't run
the runner (it needs a Docker socket to start its workers).

## Launch it

In the [control panel](https://cloud.digitalocean.com/droplets/new):

1. Choose a region.
2. Under **Choose an image**, **OS**: Ubuntu, 24.04 (LTS) x64.
3. Choose a plan with at least 2 vCPUs and 4 GB of memory, such as **Basic**, **Regular**, 2 vCPUs / 4 GB.
4. Under **Authentication**, choose your SSH key.
5. Under **Additional Options**, turn on **Startup scripts** and paste the user data: these lines,
   with the runner image Dispand names when you add a runner (built from its own commit):

   ```sh
   #!/usr/bin/env bash
   set -euo pipefail
   curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/main/deploy/runner/cloud-init.sh | DISPAND_RUNNER_IMAGE=<image> bash
   ```

   Or paste `cloud-init.sh` itself, which runs `latest`.
6. **Create Droplet**.

Or with [`doctl`](https://docs.digitalocean.com/reference/doctl/), signed in to your account
(`doctl compute ssh-key list` gives your key's ID, `doctl compute region list` the regions), with
the lines above saved as `user-data.sh`:

```sh
doctl compute droplet create dispand-runner --image ubuntu-24-04-x64 --size s-2vcpu-4gb --region <region> \
  --ssh-keys <key id> --user-data-file user-data.sh --wait
```

A new Droplet has no firewall: to keep SSH to your own addresses, add a
[Cloud Firewall](https://docs.digitalocean.com/products/networking/firewalls/) that allows inbound
SSH from them only.

## Pair it

Once the Droplet is up (cloud-init takes a few minutes, `cloud-init status --wait` tells when it's
done), sign in with `ssh root@<droplet address>` or the Droplet Console and follow
[the pairing step](../README.md#pair-it) (as root, without `sudo`).

Remove it: destroy the Droplet, then revoke the runner in Dispand.
