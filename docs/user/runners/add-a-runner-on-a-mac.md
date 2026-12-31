---
title: Add a runner on a Mac
description: Run Dispand's agents on your Mac, in a VM that one command makes, pairs with your workspace and starts.
---

A runner is a machine that runs your agents. On a Mac, one command makes a VM for it
and pairs it with your workspace. You need Node.js 26 or later, and a manager of the
workspace to approve the runner.

1. In a terminal, run `npx dispand runner --server https://dispand.example.com`,
   with the address you open Dispand at in place of `dispand.example.com`. Leave out `--server` and the command asks for it.
2. Choose where the runner goes. On a Mac with Apple silicon, a Tart VM is recommended;
   Multipass also works. If the tool is missing, the command offers to install it with
   Homebrew.

   Before it changes anything, the command checks that your Dispand answers at that address,
   the tool, whether a VM of that name exists, and your Mac's memory, CPUs and free disk
   against what the VM gets: 8 GB of memory, 4 CPUs, and a disk that grows up to 40 GB.
   It lists the results. A problem stops it, with what to do; a warning, such as tight
   memory, doesn't.
3. Wait while the command makes the VM and installs the runner in it. With Tart, the
   command downloads a ready-made runner VM, about 3.5 GB the first time: Docker, gVisor
   and the runner are already in it. If that image can't be downloaded, it installs
   them on a plain Ubuntu VM instead, which takes a few minutes more. Multipass always
   installs them.
4. Your browser opens the approval page. Check that the code matches the one in the
   terminal and that the machine is yours, then choose **Approve**. If you don't manage
   the workspace, send the link to someone who does.
5. Back in the terminal, the runner shows who approved it and for which workspace, and
   asks `Save this pairing? [y/N]`. Check them and type `y`: any other answer discards the
   approval, and the runner isn't added.
6. Choose the provider your agents use (`anthropic` or `openai`)
   and type its API key. The key stays hidden while you type, and Ctrl-U clears it. It
   goes to the runner in the VM, not to Dispand. Type `none` to set it later.

After the approval, if your Dispand names another runner image than the one the runner
runs (Dispand names the one built from its own commit), the command shows both and asks
whether to move the runner there, as the commands in its outdated banner would
([Update a runner](update.md)). Type `y` to move it. Press Enter to keep the runner's
image. If the move fails, the runner goes back to its image.

The command then waits for the runner's sandbox self-test. When it passes on gVisor, the
runner appears online in Dispand. If it fails, the command stops the runner and says so.

The ready-made Tart VM holds no password, key or login of anyone else's: each VM makes
its own SSH host keys and machine ID when it first starts, and its `admin` account has
no password. To open a shell in it, run `tart exec -i dispand-runner bash`, with the VM's
name. A VM made from Tart's plain Ubuntu image instead keeps that image's own settings,
including its `admin` account's password (`admin`). A Multipass VM keeps Multipass's.

The VM runs only while the `tart run` the command started does. After you restart your Mac, or if the VM stopped, start it again with its name:

```sh
tart run dispand-runner --no-graphics
```

Nothing starts the VM for you.

To add a second runner, run the command again with `--name` and another VM name. If a
VM of that name already exists, the command stops and tells you how to remove it.

At most 5 machines from one network address can wait for approval at once. Past that,
the command stops with `pairing failed: HTTP 429`. Approve or refuse the waiting ones, or
wait 10 minutes for them to expire. Then remove the VM the command made (running it again
with the same name shows how) and run the command again.

If a step after you confirm the pairing stops, the runner is still paired. The terminal shows the
two commands that set its key, typed hidden, and restart it.

## Set or change the model key

The runner's container is inside the VM, so the key commands Dispand shows don't work in your
Mac's own terminal. Run these there instead: they reach into the VM, and the key stays
hidden while you type it. Use `openai` in place of `anthropic` for Codex. If you gave the
VM another name with `--name`, put it in place of the `dispand-runner` that follows `exec`
(`exec -i` in the first Tart command).

For a Tart VM:

```sh
(printf 'Key: '; read -rs KEY; echo; printf '%s\n' "$KEY" | tart exec -i dispand-runner sudo docker exec -i dispand-runner dispand-runner model-key anthropic)
tart exec dispand-runner sudo docker restart dispand-runner
```

For a Multipass VM, on a Mac or on Linux:

```sh
(printf 'Key: '; read -rs KEY; echo; printf '%s\n' "$KEY" | multipass exec dispand-runner -- sudo docker exec -i dispand-runner dispand-runner model-key anthropic)
multipass exec dispand-runner -- sudo docker restart dispand-runner
```

See [Model keys and machine logins](credentials.md) for what the key is for.
