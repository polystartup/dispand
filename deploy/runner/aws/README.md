# A runner on AWS

`runner.yaml` is a CloudFormation template: one Ubuntu 24.04 instance that runs `../cloud-init.sh`
as its user data, with a security group that only opens SSH to the addresses you give. Guide:
[A runner on AWS](../../../docs/user/runners/aws.md). Pairing:
[Add a runner](../../../docs/user/runners/add.md#what-the-pair-command-does).
