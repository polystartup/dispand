---
title: Harnesses
description: A harness is what an agent runs on. Connect a cloud API (Anthropic, OpenAI, OpenAI-compatible) or Claude Code and Codex on a runner, and set sessions at once.
sidebar:
  order: 3
---

A harness is what an agent runs on. An agent picks one harness, and a harness can serve many agents. There are two types:

| Type | What it is | Needs a runner |
| --- | --- | --- |
| **Cloud** | Anthropic, OpenAI or an OpenAI-compatible API, with your key. The Dispand server calls the provider. | No |
| **CLI** | Claude Code or Codex on one of your machines. | Yes |

Open the account menu, then **Harnesses**. The page has two tabs, **Harnesses** and **Runners**. Any member can see them. Anyone with a role other than Read-only can add their own Private harness. People with **Manage harnesses and model keys** add one for the whole workspace, edit any Workspace harness and change its limits, and can delete anyone's harness. Only the owner of a Private harness edits it: its key, address, model, token cap and limits.

An empty workspace shows **No harness yet**. Choose **New harness** and pick **Cloud** or **CLI**.

## Private and Workspace harnesses

Each harness is either **Private** or **Workspace**, shown next to its name in the list:

- A **Workspace** harness serves anyone in the workspace whose agent picks it, and its key pays for their work.
- A **Private** harness serves only its owner's own work: their chats and the Jobs of their private triggers.

A Private harness with a model key is its owner's money, like their own subscription: its work costs the workspace nothing, and no budget holds it. A limit per Job, such as one set on their own agent, caps it: the Job stops once it is reached. Its owner sees its use on **Your usage**. A Workspace harness's work counts toward budgets, and so does a Private CLI harness's, as its runner's key or login does. See [Budgets](../automate/budgets.md).

A new harness asks **Who it serves**: **Only my own work** or **Everyone in** and the workspace's name. Without **Manage harnesses and model keys**, the form says "It will be Private: it serves only your own work." A CLI harness on a Private runner is always Private, since that runner serves only its owner's own work. To change it later, use **Change** in the harness's **Who has access** line. A harness with a model key that is made Private loses its key, and its owner adds their own: a Private key is always one its owner put there. So only someone who may manage harnesses and model keys makes one that holds the workspace's key Private. Made Workspace again, it keeps that key.

A CLI harness runs on its runner, and whoever holds that machine can read everything that runs on it. See [Private and Workspace runners](../runners/index.md#private-and-workspace-runners).

Without **Manage harnesses and model keys**, a Private harness stays within its owner's reach: no **OpenAI-compatible** provider or **Base URL** of their own, and only **Ask before acting** or **Plan only** on a runner that isn't their own Private one. "Wider modes need the "Manage harnesses and model keys" permission, unless the runner is your own Private one."

Who added a harness is shown only to people with **Oversee private items**, as "Added by" and their name. If the owner of a Private harness is made Read-only, it shows **Paused**: it serves nothing until they work in the workspace again. If they are removed, it is deleted, or keeps only its settings, without its key, while an agent still uses it. See [Remove someone](../workspace/people.md).

## Create a cloud harness

1. Choose **New harness**, then **Cloud**.
2. Paste your **API key**. A key that starts with `sk-ant` picks Anthropic ("Picked from your key. Change it if it's wrong."). For any other key, pick the **Provider**. For **OpenAI-compatible**, also enter the server's **Base URL**; its key is optional.
3. Choose **Next**. Dispand checks the key with the provider and fills in the rest of the form.
4. Check the form, then choose **Create harness**.

The form has these fields:

| Field | Notes |
| --- | --- |
| **Name** | Up to 100 characters. |
| **Provider** | **Anthropic**, **OpenAI** or **OpenAI-compatible**. It can't change once the harness is saved. |
| **Base URL** | Shown for OpenAI-compatible, where it is required, for example `https://llm.example.com/v1`. |
| **API key** | Stored encrypted and never shown again. When a key is set, the field says "Set: leave empty to keep". On an OpenAI-compatible harness, **Remove the stored key** deletes it. |
| **Default model** | The model agents use unless they pick their own. Required. |
| **Default effort** | **Low**, **Medium** or **High**. Not offered for OpenAI-compatible. |
| **System prompt** | Sent before the agent's own prompt in every session. |
| **Max tokens (optional)** | A whole number from 1 to 1,000,000. |
| **Temperature (optional)** | A number from 0 to 2. OpenAI-compatible only. |

For an OpenAI-compatible harness, the form also holds the model's prices, which Dispand uses to estimate spending. See [Budgets and spending](../automate/budgets.md).

Rules to know:

- A key is sent only to an `https://` address.
- The address can't contain a user name or password: the key has its own field.
- Changing the base URL drops the stored key and the prices set for it.
- If the check fails, the form says why ("The provider refused the key.", "The provider accepted the key but refuses its calls.", that it couldn't reach the host, or what the host answered instead of its models: a 404 often means the base URL lacks `/v1`) and that nothing was filled in: complete the fields yourself, or correct the key.

:::self-hosted
In a Docker install, `localhost` in a base URL is Dispand's own container, not the machine. For a model server on the same machine, use `http://host.docker.internal:<port>/v1` with Docker Desktop, or the address of the machine's `docker0` interface on Linux (`ip -4 addr show docker0`). The server must listen on that address, not only on `127.0.0.1`.

A key goes over plain `http://` only to an address on the Dispand server itself: `localhost`, a `127.x.x.x` address or `[::1]`.
:::

:::hosted
app.dispand.com can't reach addresses on private networks, so an OpenAI-compatible server needs a public address. Only a runner reaches machines on your own network.
:::

## Create a CLI harness

You need a runner first. See [Runners](../runners/index.md) and [Add a runner](../runners/add.md).

1. Choose **New harness**, then **CLI**.
2. Enter a **Name**.
3. Pick the **CLI**: **Claude Code** or **Codex**.
4. Pick the **Runner**. Options say "(offline)" or "(needs an update)" when that applies. A runner that hasn't reported the CLI is disabled, for example "build-01 hasn't reported Codex." **Add a runner…** starts the runner flow.
5. Pick the **Permissions** (see below).
6. Pick the **Default model**: **CLI default** or one the CLI lists, and its reasoning effort. If the list fails, use **Custom model…** to type an id.
7. Choose **Create harness**.

If plugins you installed can install natively on this harness, a **Native plugins** step follows: tick the ones you want. Then the page says, for example, "Claude on build-01 is ready." with a **Create an agent** button. When its runner still needs something, it says "Claude on build-01 is saved." with what to do.

The hint under **Runner** tells you what to fix:

- A CLI that is too old: update it on the runner to the minimum version (see [Update a runner](../runners/update.md)), then choose **Refresh CLIs** on the runner: open the account menu, then **Harnesses**, then the **Runners** tab. See [Manage runners](../runners/manage.md).
- A container runner without the key of the CLI's provider: run the command the hint shows on the runner's machine, or [inside its VM](../runners/add-a-runner-on-a-mac.md#set-or-change-the-model-key) if `npx dispand runner` made one. It sets the key and restarts the runner. Signing in to a CLI inside the container does nothing.
- Codex not signed in, on a bare install: run `codex login` as the runner's user, then refresh the CLIs. See [Model keys and machine logins](../runners/credentials.md).

A harness can't change between CLI and cloud. Create a new one instead.

### Permission modes

| Mode | Claude Code | Codex | What it does |
| --- | --- | --- | --- |
| **Ask before acting** | Yes | Yes | Commands and file edits ask before they run, unless a remembered rule allows them. |
| **Accept file edits** | Yes | No | Claude Code's mode where file edits go ahead. Commands still ask. |
| **Plan only** | Yes | No | Claude Code's plan mode. |
| **Bypass permissions** | Yes | Yes | No asking. On a bare install, needs the runner's own approval, below. |

On a bare-install runner, **Bypass permissions** is refused unless the machine allows it. A container runner allows it without any setting, because its worker container is the sandbox: any manager can pick the mode for a harness that runs there. On a bare install, set `allowBypass` to `true` in its `config.json`, then restart the runner. The form shows the exact path and command for the runner's install. A bare-install session started without that setting fails with "bypassPermissions is not allowed by this runner's config (allowBypass)". See [Runner configuration](../runners/config.md).

Even in bypass mode, tools that Dispand manages still follow each agent's **Ask before use** switches.

## Edit or delete a harness

Choose a harness in the list to open **Edit harness**. The list shows a CLI harness as its CLI and version on its runner with its permission mode, for example "Claude Code 2.1.250 on build-01 · Ask before acting", with the runner's status. A cloud harness shows its provider and model.

Someone who can't change the harness reads it without **Save** or **Delete**: "Only someone with Manage harnesses and model keys changes it, or its owner while it is Private."

**Delete** is refused while an agent uses the harness: "An agent uses this harness. Delete or move the agent first." See [Create and edit agents](agents.md).

## Sessions at once

Under the list, **Sessions at once** sets how many sessions of each harness may work at the same time. Each harness shows how many are working and waiting ("2 working · 1 waiting") and an **At most at once** field. Choose **Save** after changing it.

- The default is 5. The range is 1 to 100. It applies to cloud and CLI harnesses alike.
- Past the limit, Jobs wait their turn. None is dropped.
- A session holds its place while it works. A chat gives it back between turns, while it waits for your next message or for an answer to a Question.
- The queue serves a person who is waiting first, then Jobs that resume, then new starts, each in arrival order.
- A Job of an agent set to **Match tags** waits on every harness its tags match while all are busy. The first of them to free a place takes it, if the Job can still run there. A harness whose runner is offline is tried once the runner reconnects.
- Raising the limit starts queued work at once, and lets agents spend more. Lowering it stops nothing that is running.
- A runner that is offline doesn't fail a start. The start is sent again when the runner reconnects.

A runner also holds at most 1,000 live sessions.

## Other settings on the page

Once a harness exists, the **Harnesses** page also holds the **Files** section, the files quota that only the organization owner changes (see [Files](../data/files.md#set-the-files-quota)), and the **Permissions** section with **Enable strict permissions** (see [Tool permissions](../inbox/permissions.md)).

:::hosted
On app.dispand.com you still run your own runner for Claude Code and Codex. Cloud harnesses need none. See [Runners](../runners/index.md).
:::
