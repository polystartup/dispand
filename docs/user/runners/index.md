---
title: Runners
description: A runner runs Claude Code and Codex for your agents on a machine you control. What it is, the two kinds, and how credentials and isolation work.
sidebar:
  order: 1
---

A runner is a small program that runs Claude Code and Codex sessions for your agents, on a machine you control. You need one only for agents that use a CLI harness. Agents on a cloud harness (Anthropic, OpenAI or an OpenAI-compatible API) are called by the Dispand server directly and need no runner. See [Harnesses](../agents/harnesses.md).

## How a runner connects

The runner dials out to Dispand over a WebSocket (`/runner/ws`). It opens no port and Dispand never connects to the machine by SSH. If the machine is off or offline, work for it waits and starts when the runner reconnects.

The runner needs a Linux machine. On a Mac or Windows computer, run it in a Linux VM or use one of the cloud targets. A runner on a laptop that sleeps runs nothing at a scheduled time: the Job waits and starts when the runner reconnects. For work on a schedule, use a machine that stays on.

A runner belongs to one workspace. Several harnesses can use the same runner, for example a Claude Code harness and a Codex harness, or two Claude Code harnesses with different permission modes.

To see the runners, open the account menu, then **Harnesses**, then the **Runners** tab. Every member sees the workspace's runners and their own Private ones. Anyone who works in the workspace can add a Private runner; adding a runner for the whole workspace, and moving, updating or deleting the workspace's runners, is for people with **Manage runners**.

## Private and Workspace runners

Each runner is either **Private** or **Workspace**, shown next to its name in the list:

- A **Workspace** runner runs the work of anyone in the workspace whose agent picks it.
- A **Private** runner runs only its owner's own work: their chats and the Jobs of their private triggers. Nobody else's work goes to it, even when their agent picks it.

Whoever holds the machine can read everything that runs on it, private conversations included. That is why a Private runner serves only its owner's own work, and why only people with **Manage runners** can give a runner to the whole workspace.

Who registered a Workspace runner is shown only to managers and the organization owner. If the owner of a Private runner is made Read-only, the runner shows **Paused**: it serves nothing until they work in the workspace again. If they are removed, it is unpaired and deleted. See [Remove someone](../workspace/people.md).

:::hosted
On app.dispand.com you still run the runner yourself, on a machine you control.
:::

:::self-hosted
The runner is separate from the Dispand server. It can run on the same machine as the server or on any other Linux machine that can reach the server over HTTPS.
:::

## Two kinds of runner

| | Container runner | Bare install |
| --- | --- | --- |
| Set up by | **Add runner** on the **Runners** tab (Docker on a Linux machine) | `install.sh`, an advanced option: see [Bare install](bare-install.md) |
| Where the CLIs run | In one sandboxed worker container per conversation | Directly on the machine, as the user who installed it |
| Credential for workspace work | The runner's model keys: see [Model keys and machine logins](credentials.md) | The CLIs' own logins on the machine |
| Personal subscriptions | Yes, under gVisor only: see [Use your Claude or ChatGPT subscription](subscriptions.md) | No |
| Updates | Pull the image the **Runners** tab names and recreate the container | **Update runner** button, or `install.sh --update` |

Use the container runner unless you have a reason not to. **Add runner** sets it up on any of eight targets, and the setup pages start at [Add a runner](add.md).

## gVisor and runc

The container runner runs each conversation in its own worker container. At every start it looks for gVisor (`runsc`) on the machine's Docker:

- **With gVisor**, every session mode runs: Claude Code and Codex, in every permission mode.
- **Without gVisor**, the worker runs under Docker's default runtime (runc). Only Claude Code and restricted sessions (the Jobs where Stem settles a plugin update's conflicts) are allowed there. An ordinary Codex session is refused, and personal subscriptions are not available.

The setup targets that use `cloud-init.sh` install gVisor for you. On a Docker Compose host, you install it yourself. See [Sandbox and what a runner may do](sandbox.md) for what the isolation covers.

## Credentials in one paragraph

A container runner holds a model key per provider (`anthropic` for Claude Code, `openai` for Codex) that its supervisor adds to model requests. Workers never see it. A bare install uses whatever `claude` and `codex` are signed in with on the machine. A member can also enroll their own Claude or ChatGPT subscription on a container runner under gVisor, which then serves their own work: the Jobs and chats they start by hand and the Jobs of their own schedules (see [Use your Claude or ChatGPT subscription](subscriptions.md)). Everything else on a container runner runs on its model key and fails without one.

## Where to go next

- [Add a runner](add.md): pair a new machine.
- [Model keys and machine logins](credentials.md) and [Use your Claude or ChatGPT subscription](subscriptions.md): credentials.
- [Sandbox and what a runner may do](sandbox.md): the isolation and its limits.
- [Update a runner](update.md), [Manage runners](manage.md), [Runner configuration](config.md).
- [Troubleshooting runners](troubleshooting.md).
