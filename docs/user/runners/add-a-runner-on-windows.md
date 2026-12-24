---
title: Add a runner on Windows
description: Run Dispand's agents on a Windows PC, in a Multipass VM that one command makes, pairs with your workspace and starts.
---

A runner is a machine that runs your agents. On Windows, one command makes a Linux VM
for it with [Multipass](https://canonical.com/multipass) and pairs it with your
workspace. You need Node.js 26 or later, a PC that can run VMs (Hyper-V on Windows Pro,
Enterprise or Education, or VirtualBox on Windows Home, as Multipass describes), and a
manager of the workspace to approve the runner.

1. In a terminal (PowerShell or Command Prompt), run
   `npx dispand runner --server https://dispand.example.com`, with the address you open
   Dispand at in place of `dispand.example.com`. Leave out `--server` and the command asks for it.
   If PowerShell says that running scripts is disabled, run `npx.cmd dispand runner` instead.

   Before it changes anything, the command checks your Node.js, that your Dispand answers at
   that address, your Windows edition, that virtualization is on, Multipass, whether a VM of
   that name exists, and your PC's memory, CPUs and free disk against what the VM gets: 8 GB
   of memory, 4 CPUs, and a disk that grows up to 40 GB. It lists the results, the same way
   as on a Mac or Linux. A problem stops it, with what to do; a warning, such as tight
   memory, doesn't. On Windows Home, which has no Hyper-V, Multipass needs VirtualBox: the
   command stops until it is installed (`winget install Oracle.VirtualBox`, then a new terminal).
2. If Multipass is missing, the command offers to install it with `winget`, Windows'
   package manager. Windows may ask you to allow the install. Then open a new terminal,
   so that Windows finds Multipass, and run the command again.
3. Wait while the command makes the VM and installs the runner in it. The first time
   takes a few minutes.
4. Your browser opens the approval page. Check that the code matches the one in the
   terminal and that the machine is yours, then choose **Approve**. If you don't manage
   the workspace, send the link to someone who does.
5. Back in the terminal, choose the provider your agents use (`anthropic` or `openai`)
   and type its API key. The key stays hidden while you type, and Ctrl-U clears it. It
   goes to the runner in the VM, not to Dispand. Type `none` to set it later.
6. The command waits for the runner's sandbox self-test. When it passes on gVisor, the
   runner appears online in Dispand. If it fails, the command stops the runner and says so.

If the check finds virtualization off, or Multipass still doesn't answer after 2 minutes (the check
can't always tell, inside a VM for example), the command stops and says what to do. Check it in Task Manager: **Performance**, **CPU**, then
**Virtualization** should say **Enabled**. If it says **Disabled**, turn it on in the PC's firmware
settings (UEFI or BIOS, often called Intel VT-x or AMD-V), restart, and run the command again. On
Windows Pro, Enterprise or Education, also turn on Hyper-V in **Turn Windows features on or off**.
A PC that can't run VMs can't host a runner: use another machine.

To add a second runner, run the command again with `--name` and another VM name. If a
VM of that name already exists, the command stops and tells you how to remove it.

If a step after the approval stops, the runner is still paired. The terminal shows how
to finish: open the VM's shell with `multipass shell <VM name>`, set the key there with
the command shown, typed hidden, then restart the runner.

To remove the runner, run `multipass delete --purge dispand-runner`, then delete it in
Dispand (see [Manage runners](manage.md)).

## WSL2

The command doesn't set a runner up in WSL2. The runner needs gVisor as its sandbox,
and it hasn't been confirmed that gVisor runs under WSL2's kernel. Use the Multipass VM.
