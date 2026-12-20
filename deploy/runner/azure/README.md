# A runner on Azure

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fpolystartup%2Fdispand%2Fmain%2Fdeploy%2Frunner%2Fazure%2Fazuredeploy.json)

`main.bicep` (compiled to `azuredeploy.json`, which the button deploys) creates one Ubuntu 24.04 VM
that runs `../cloud-init.sh` as its custom data, with a network security group that only opens SSH
to the addresses you give. Guide: [A runner on Azure](../../../docs/user/runners/azure.md).
Pairing: [Add a runner](../../../docs/user/runners/add.md#what-the-pair-command-does).
