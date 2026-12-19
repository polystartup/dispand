# A runner on Linode (Akamai Cloud)

A Linode (Ubuntu 24.04 LTS) that runs [`../cloud-init.sh`](../cloud-init.sh) as its user data,
behind a Cloud Firewall that drops everything inbound but SSH from the addresses you give. Linode
has no link that creates a Linode with user data. The only prefilled form is a public StackScript's,
which would live on a Linode account rather than in this repository, can't be made private or
deleted once public, and shows its publisher's username. Its Marketplace documents no way for a
vendor to submit an app today. Guide: [A runner on Linode](../../../docs/user/runners/linode.md).
Pairing: [Add a runner](../../../docs/user/runners/add.md#what-the-pair-command-does).
