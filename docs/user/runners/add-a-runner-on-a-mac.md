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
3. Wait while the command makes the VM and installs the runner in it. The first time
   takes a few minutes.
4. Your browser opens the approval page. Check that the code matches the one in the
   terminal and that the machine is yours, then choose **Approve**. If you don't manage
   the workspace, send the link to someone who does.
5. Back in the terminal, choose the provider your agents use (`anthropic` or `openai`)
   and type its API key. The key stays hidden while you type, and Ctrl-U clears it. It
   goes to the runner in the VM, not to Dispand. Type `none` to set it later.

The command then waits for the runner's sandbox self-test. When it passes on gVisor, the
runner appears online in Dispand. If it fails, the command stops the runner and says so.

To add a second runner, run the command again with `--name` and another VM name. If a
VM of that name already exists, the command stops and tells you how to remove it.

At most 5 machines from one network address can wait for approval at once. Past that,
the command stops with `pairing failed: HTTP 429`. Approve or refuse the waiting ones, or
wait 10 minutes for them to expire. Then remove the VM the command made (running it again
with the same name shows how) and run the command again.

If a step after the approval stops, the runner is still paired. The terminal shows the
two commands that set its key, typed hidden, and restart it.
