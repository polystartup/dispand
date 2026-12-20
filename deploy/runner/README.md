# One-click runners

A runner runs Dispand's CLI sessions (Claude Code, Codex) on a machine you control: one container
image, `ghcr.io/polystartup/dispand-runner` (the supervisor, see
[`apps/runner/README.md`](../../apps/runner/README.md)), started from `cloud-init.sh` in a container
named `dispand-runner`. The guide is in the user docs, in `docs/user/runners/`: start with
[Add a runner](../../docs/user/runners/add.md).

The targets, each with its files next to its README:

- Any Linux VM: `cloud-init.sh` ([guide](../../docs/user/runners/linux-vm.md))
- [Docker Compose](compose/README.md) ([guide](../../docs/user/runners/docker-compose.md))
- [AWS](aws/README.md) ([guide](../../docs/user/runners/aws.md))
- [Azure](azure/README.md) ([guide](../../docs/user/runners/azure.md))
- [DigitalOcean](digitalocean/README.md) ([guide](../../docs/user/runners/digitalocean.md))
- [Google Cloud](gcp/README.md) ([guide](../../docs/user/runners/google-cloud.md))
- [Oracle Cloud](oracle/README.md) ([guide](../../docs/user/runners/oracle-cloud.md))
- [Linode](linode/README.md) ([guide](../../docs/user/runners/linode.md))
- [VM images](images/README.md) (qcow2, OVA), once a release carries them

## Pair it

Nothing here holds a secret or your server's address. You pair the runner afterwards, in an SSH or
console session on the machine, with the code Dispand shows when you add a runner:
[Add a runner](../../docs/user/runners/add.md#what-the-pair-command-does). Then set a model key or
sign in with a subscription: [model keys](../../docs/user/runners/credentials.md),
[subscriptions](../../docs/user/runners/subscriptions.md).

To update or remove a runner: [Update a runner](../../docs/user/runners/update.md) and
[Manage runners](../../docs/user/runners/manage.md).
