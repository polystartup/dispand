---
title: Add a runner on Linux
description: Run Dispand's agents on a Linux machine, in its own Docker with gVisor or in a Multipass VM, set up and paired with one command.
---

A runner is a machine that runs your agents. On Linux, one command sets it up on the
machine itself or in a VM, and pairs it with your workspace. You need Node.js 26 or
later, and a manager of the workspace to approve the runner.

1. In a terminal, run `npx dispand runner --server https://dispand.example.com`,
   with the address you open Dispand at in place of `dispand.example.com`. Leave out `--server` and the command asks for it.
2. Choose where the runner goes:
   - **This machine, in Docker with gVisor** (recommended). See [On this machine](#on-this-machine).
   - **A Multipass VM on this machine**. If Multipass is missing, the command offers to install it with `sudo snap install multipass`.

   Before it changes anything, the command checks that your Dispand answers at that address,
   then for this machine its system, an earlier runner and Docker's settings file, and for a
   VM the memory, CPUs and free disk it gets (8 GB, 4 CPUs, a disk that grows up to 40 GB).
   It lists the results. A problem stops it, with what to do; a warning doesn't.
3. Wait while the command installs the runner. The first time takes a few minutes.
4. Your browser opens the approval page. Check that the code matches the one in the
   terminal and that the machine is yours, then choose **Approve**. If you don't manage
   the workspace, send the link to someone who does. Without a browser on this machine
   (over SSH, for example), open the link the terminal shows on another device. In a
   Multipass VM, if your Dispand names another runner image than the one the runner runs,
   the command shows both and asks whether to move the runner there. Type `y` to move it,
   or press Enter to keep it.
5. Back in the terminal, the runner shows who approved it and for which workspace, and
   asks `Save this pairing? [y/N]`. Check them and type `y`: any other answer discards the
   approval, and the runner isn't added.
6. Choose the provider your agents use (`anthropic` or `openai`)
   and type its API key. The key stays hidden while you type, and Ctrl-U clears it. It
   goes to the runner, not to Dispand. Type `none` to set it later, or to use your own
   Claude or Codex [subscription](subscriptions.md) instead.
7. The command waits for the runner's sandbox self-test. When it passes on gVisor, the
   runner appears online in Dispand.

## On this machine

The runner runs in this machine's own Docker, with gVisor as its sandbox. Before it
changes anything, the command lists what it will install or change, and asks. Nothing
changes unless you answer `y`. It then runs [`cloud-init.sh`](linux-vm.md#what-the-script-does)
as root with `sudo`, which asks for your password in the terminal. Depending on what is
already there, it:

- installs Docker, from Docker's repository;
- installs gVisor (`runsc`);
- adds gVisor's runtime to `/etc/docker/daemon.json`. Every other setting in the file stays, and a copy of it is saved next to it first. Docker reloads its settings without restarting, so your running containers keep running;
- starts the runner's container, `dispand-runner`.

:::caution[Keep other workloads off this machine]
The runner's container gets the Docker socket, which is root on this machine, so that
it can start one sandboxed worker per conversation. Use a machine, or a Multipass VM,
that runs nothing else you care about.
:::

The command runs on the systems it was tried on: Ubuntu 24.04 and 26.04, Debian 13 and Fedora 45,
on amd64 and arm64. On another system it stops and changes nothing. Choose a Multipass VM
there, or [set the runner up by hand](#other-systems). Docker installed as a snap,
rootless Docker, Docker Desktop and a Docker that labels containers for SELinux (Fedora's
`moby-engine`) don't run gVisor here: use a Multipass VM.

### A runner already here

The command never replaces a runner. If Docker is installed but stopped, the command asks you
to start it first, so that it can see what is there. If this machine already has a paired runner, the
command stops and changes nothing. If a `dispand-runner` container waits to be paired
(an earlier run stopped before the approval, for example), the command keeps it and
pairs it. If only the `dispand-runner` volume of a removed runner is left, the command stops
and says how to remove it. If a run stops before the approval, run the command again: it picks up where it
stopped. After the approval, finish with the commands it prints (see [After a stop](#after-a-stop)).

### When gVisor can't run here

The runner needs gVisor. Before pairing, the command checks that gVisor starts a
container on this machine. If it can't, the command says so and offers a Multipass VM
instead. It never falls back to a weaker sandbox. The runner isn't paired, and Docker,
gVisor and the waiting container stay installed: `sudo docker rm -f dispand-runner`
removes the container.

After the key, the runner restarts and runs its sandbox self-test. If the self-test
fails, or passes only without gVisor, the command stops the runner and says so. Delete
the runner in Dispand (see [Manage runners](manage.md)), then run the command again and
choose a Multipass VM.

## Other systems

On a system the command doesn't run on, set the runner up by hand: install Docker and
gVisor as [Docker Compose](docker-compose.md#install-gvisor) shows, then follow that page. Where
gVisor's packages don't fit your system, choose a Multipass VM instead.

## After a stop

If a step after you confirm the pairing stops, the runner is still paired. The terminal shows the
two commands that set its key, typed hidden, and restart it.

To remove a runner from this machine, run `sudo docker rm -f dispand-runner && sudo docker volume rm dispand-runner`,
then delete it in Dispand. To remove a Multipass VM, run `multipass delete --purge dispand-runner`.
