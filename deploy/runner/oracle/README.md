# A runner on Oracle Cloud

[![Deploy to Oracle Cloud](https://oci-resourcemanager-plugin.plugins.oci.oraclecloud.com/latest/deploy-to-oracle-cloud.svg)](https://cloud.oracle.com/resourcemanager/stacks/create?zipUrl=https://github.com/polystartup/dispand/raw/main/deploy/runner/oracle/stack.zip)

`main.tf` is a Resource Manager stack (Terraform): one Ubuntu 24.04 instance that runs
`../cloud-init.sh` as its user data, in a VCN of its own. Guide:
[A runner on Oracle Cloud](../../../docs/user/runners/oracle-cloud.md). Pairing:
[Add a runner](../../../docs/user/runners/add.md#what-the-pair-command-does).

The button deploys `stack.zip`, which holds `main.tf`, `schema.yaml` (the stack's form) and
`cloud-init.sh` at its root: Resource Manager takes a zip, not a folder. CI checks that it holds
exactly these files, unchanged. After changing one of them (or after a provider bump by
Dependabot), rebuild it:
`rm stack.zip && zip -X -j stack.zip main.tf schema.yaml ../cloud-init.sh`.
