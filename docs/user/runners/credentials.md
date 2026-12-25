---
title: Model keys and machine logins
description: Which credential a runner uses for Claude Code and Codex work, how to set a model key on a container runner, and what a bare install uses instead.
sidebar:
  order: 11
---

A CLI harness needs a credential to reach the model provider. Which one it uses depends on the kind of runner and on who started the work.

## Which credential runs what

| Work | Container runner | Bare install |
| --- | --- | --- |
| Jobs started by a table change, a poll or a page, the consults under them and under any schedule's Jobs, workflow runs started by a page or a Job, other people's work, schedules kept on the workspace's model key, and your own if you have not enrolled a subscription | The runner's **model key** for the CLI's provider | The machine's own CLI login |
| With your subscription enrolled: the Jobs and chats you start by hand, the workflow runs you start yourself, the consults of a chain of your own Jobs whose first one you started by hand, and the Jobs and runs of your own schedules, even after someone else edits them | Your personal subscription (gVisor only): see [Use your Claude or ChatGPT subscription](subscriptions.md) | No subscription: the machine's own CLI login, as in the row above |

The model key's provider depends on the CLI: Claude Code uses `anthropic`, Codex uses `openai`.

## Container runner: set a model key

On the machine that runs the runner, after it is paired:

```sh
sudo docker exec -it dispand-runner dispand-runner model-key anthropic
sudo docker restart dispand-runner
```

If `npx dispand runner` made the runner in a VM, the container is inside that VM: use [the commands for a Tart or Multipass VM](add-a-runner-on-a-mac.md#set-or-change-the-model-key) instead.

Use `openai` instead of `anthropic` for Codex. The command asks `anthropic API key:` (or `openai API key:`) and reads the key from your terminal. To give it without typing, set the `DISPAND_MODEL_KEY` environment variable for the command. The key is never accepted as an argument, where other users could read it.

- The command needs a paired runner: it edits the runner's saved configuration.
- Submitting an empty key removes the key for that provider.
- It prints `Set this runner's anthropic key; restart the runner to use it.` Restart the runner for the key to take effect.
- Only `anthropic` and `openai` are accepted. OpenAI-compatible providers are for cloud harnesses, not for CLIs on a runner.
- The key is stored in the runner's `config.json` (mode 0600). Dispand learns only the provider names a runner holds, never the keys.

If a Codex harness needs the key, run the command with `openai` on the same runner. The **Model key command** shown in **Add runner** is written for `anthropic`, so change the provider for Codex.

### Why workers never see the key

Each conversation runs in its own worker. The supervisor adds the key itself, on the provider's model requests only (Anthropic `/v1/messages` and `count_tokens`, OpenAI `/v1/responses`), sent to the provider's own address with no redirects followed. The supervisor counts every such request by the provider's own figures, whatever in the conversation made it, and refuses them once a budget or a Job's limit pauses the work. A worker's CLI is signed in to nothing. See [Sandbox and what a runner may do](sandbox.md).

### If the key is missing

A step that needs a model key the runner does not have fails with this message, naming the runner and provider:

> `<runner>` has no `<provider>` model key, which every run there needs except a subscriber's own work, run on their subscription: set it with `dispand-runner model-key <provider>` on that runner.

Run the command above on that runner, then restart it.

If someone enrolled their subscription on a runner that has no model key for the CLI, Dispand tells you the CLI runs only its subscriber's own work. Set the model key to let the rest of the workspace use it.

## Bare install: the machine's logins

A bare install holds no key. Claude Code and Codex run as the user who installed the runner, with that user's logins:

- **Claude Code**: whatever `claude` is signed in with on the machine (a subscription or an API key).
- **Codex**: run `codex login` as that user. Until it is signed in, the runner shows `Codex <version> (not signed in)` and a step fails with `Sign in to Codex on <runner>: run codex login there, then refresh the CLIs in runner settings.`

When that login is a subscription, chats and automatic work share its usage windows. A manager can have the work nobody waits for stop at a share of each window, so the rest is kept for chats: see [Keep part of a shared plan for people](../automate/budgets.md#keep-part-of-a-shared-plan-for-people).

Both CLIs must meet the [minimum CLI versions](update.md#minimum-cli-versions). After you install or sign in to a CLI, open the account menu, then **Harnesses**, then the **Runners** tab, open the runner and choose **Refresh CLIs**. See [Manage runners](manage.md) and [Bare install](bare-install.md).

:::note
A container runner does not use CLI logins, even one made inside the container: it needs the [model key](#container-runner-set-a-model-key) for the workspace's work. Only a subscriber's own work runs on their subscription without it.
:::

## Where you see the credential

On the **Runners** tab, a runner that holds an OpenAI key shows `Codex <version> (this runner's OpenAI key)`. A container runner without the key for a CLI shows `Codex <version> (no OpenAI key)` or `Claude Code <version> (no Anthropic key)`. The other CLI states are listed in [Manage runners](manage.md#refresh-clis).

On a Job's page, each CLI step shows which credential it runs on: **Personal subscription** or **Workspace credential**. To run your own work on your subscription, see [Use your Claude or ChatGPT subscription](subscriptions.md).
