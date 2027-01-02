---
title: Use your Claude or ChatGPT subscription
description: Sign your own Claude or ChatGPT subscription in on a container runner under gVisor and enroll it, so your own work runs on it.
sidebar:
  order: 12
---

Instead of a workspace model key, a member can run their own Claude or ChatGPT subscription on a container runner. It serves only that person's own work. Everything else keeps using the runner's model key.

## What you need

- A container runner under gVisor (`runsc`). The bare install and a runner without gVisor report no subscription and cannot enroll one. They answer `this runner can't enroll a subscription: personal subscriptions run only in the container runner under gVisor`.
- Access to the runner's machine over SSH or its console. You sign in there, never through Dispand.

Any member can enroll their own subscription. You do not need to be a manager.

## What the subscription is used for

Your subscription runs your own work on that runner, with that CLI's harness:

- the Jobs and chats you start by hand, or from a page you have open,
- the trials you start with **Try it now** (or **Try it on this item**, **Try it on this change**), even on a trigger that isn't yours or is kept on the workspace's model key. A trial is steered from its start, so every change it wants still waits for your approval. Someone else's trial never uses your subscription,
- the workflow runs you start yourself, or from a page. Runs started on an older version of Dispand, which did not record who started them, stay on the model key,
- the Jobs and workflow runs of your own triggers that start by themselves: a schedule, a table change, a poll or a webhook you created or took over, or the schedule of a workflow you created, unless it is kept on the workspace's model key,
- the workflow runs those Jobs start,
- the consults your own Jobs make, and the consults those make in turn, when every Job of the chain is yours.

Your triggers run on your subscription whoever or whatever sets them off: a colleague's change to a table, another Job's write, a webhook someone calls, a new item a poll finds. Other people's events can therefore use up part of your plan. What limits it: your own limit on the subscription (**Your usage**), the trigger's **At most, Jobs an hour** and **One at a time**, and putting the trigger on the workspace's model key. Table-change, poll and webhook triggers saved before this version, which were on the model key, now run on their owner's subscription where the owner enrolled that CLI on that runner, with no notice.

Your triggers run on your subscription even after someone else edits them, their agent or their workflow: anyone who may edit them can change what runs on your subscription, and you aren't told (the trigger's sheet names who changed it last). A trigger moves off your subscription only when someone puts it on the workspace's model key, which anyone who may edit it can do, or takes it over, which makes it theirs, Jobs included. Only you take it back off the model key. An agent can propose either change; putting a trigger on your subscription is applied only when you approve it yourself. A trigger an agent creates is the subscription of the person who approved it, and on the model key when no one did.

It is never used for:

- the Jobs of other people's triggers and of triggers kept on the workspace's model key (other than your own trials),
- a failed Job someone else runs again, and workflow runs another person's Job starts,
- other people's work.

On Claude Code and Codex harnesses, all of those use the runner's model key and fail without one. Cloud harnesses use their own key. The credential is chosen once when a step is authorized and never switched, except to your own new enrollment of the same CLI on the same runner (see [When a fresh sign-in is needed](#when-a-fresh-sign-in-is-needed)). If your subscription cannot be used at that moment, the step pauses. It does not fall back to the workspace's key.

## Steps

1. On the runner's machine, sign in.

   For Codex, with a device code to enter in your own browser:

   ```sh
   sudo docker exec -it dispand-runner dispand-runner sign-in codex -- --device-auth
   ```

   For Claude Code:

   ```sh
   sudo docker exec -it dispand-runner dispand-runner sign-in claude-code
   ```

   It shows Claude's own sign-in, the runner's `claude setup-token`: a link to open in your browser, then `Paste code here if prompted`. Sign in to your Claude subscription on that page, and paste the code it shows where the command asks. Claude then prints a long-lived token that starts with `sk-ant-oat`, and the command keeps it for the runner: there is nothing to copy. To stop, press Ctrl+C twice. The command then ends with `Not signed in: the sign-in stopped before Claude gave a token.` and keeps nothing.

   It needs a terminal at both ends (`docker exec -it`): with its output sent to a file or a pipe, it asks for a token instead, because Claude's screen shows the token. To use a token you already made with `claude setup-token` elsewhere, add `--paste` (`sign-in claude-code --paste`) and paste it when it asks, or set `DISPAND_CLAUDE_TOKEN` for the command, or pipe it in. The command refuses anything else, and says so when you paste the browser's one-time code instead. `claude` is accepted in place of `claude-code`. The token is never passed as an argument.

   If the runner is running, it tells Dispand of the new sign-in at once, and the runner's card moves on by itself. If you chose **Use my subscription on this runner** when you approved the runner, the command goes straight on to enrolling: it shows `Enrolling it with the challenge from the pairing…`, then `Enrolled: …`, and you are done. Otherwise it ends with `Signed in to Claude Code on this runner. Next, in Dispand, open Harnesses, then Runners, then this runner, and choose Enroll my subscription, then run dispand-runner enroll claude-code here.` (`Codex` for Codex). A sign-in that fails ends with a line that starts with `Not signed in:`, and one whose enrollment fails with `Signed in, not enrolled:`. Both say what to do next.

2. In Dispand, open the account menu, then **Harnesses**, then the **Runners** tab, and open the runner. Under **Your subscription**, choose **Enroll my subscription** for the CLI. The section lists only the CLIs the runner reports.
3. Dispand shows **Waiting for you to confirm it on the runner.** with a **Command** and a **Challenge**. The challenge works once, for 10 minutes. Copy it.
4. On the machine, run the command shown, for example:

   ```sh
   sudo docker exec -it dispand-runner dispand-runner enroll codex
   ```

   Use `claude-code` for Claude Code. It asks `Enrollment challenge:`. Paste the challenge. You can also set `DISPAND_ENROLLMENT_CHALLENGE`. If the CLI isn't signed in on the runner yet, the command says so before asking: sign in first. With no challenge, it says where to get one.
5. The card now reads **Your subscription is enrolled on this runner.** The runners list shows **Subscription enrolled** next to the runner.

If the challenge expired, Dispand says **The challenge expired. Start again.** If the command says `can't reach the running runner: start it (dispand-runner run), then run dispand-runner enroll …`, the runner is not running: start it and retry. **Hide the challenge** removes it from the screen.

## Rules

- One enrollment per CLI per runner. If another person's subscription is enrolled, the card says so, and enrolling yours replaces it.
- An enrollment ends when the runner reports another sign-in or none, when the runner is deleted, when you lose access to the workspace, or when you choose **Stop using my subscription**.
- You cannot move a runner's harnesses to another runner while a subscription is enrolled on it. Its subscriber ends it first, then enrolls again on the other runner.
- Runner tools run their commands next to the subscription's sign-in on the machine. When the runner has runner tools, the card names them before you enroll: enroll only if you trust them.

## Internet access

By default, a session on your subscription reaches only its model: a command such as `git clone` or `npm install` can't download anything. When the runner's configuration sets [`personalInternet`](config.md#keys), the session's commands run in a second worker beside its own. That worker reaches the network exactly as the workspace's sessions do, with the same refusals: see [Network](sandbox.md#network), including what stays reachable on your local network. It holds neither your sign-in nor the grant token, and it ends with the session. Each worker gets the runner's `workerLimits`, so such a session can use twice as much memory. Native plugins' hooks and stdio MCP servers run there too; their language servers and monitors don't run in such a session. A command that is stopped (a timeout, or you stopping the session) ends with every process it started, unless one of them left the command's process group and cleared its own environment: that one lasts until the session ends, as does anything the runner fails to stop (it logs that). Stop the session to end them. With Codex, a process a command leaves running in the background lasts until the session ends too.

### What works on the web

| In a session on your subscription | `personalInternet` off | `personalInternet` on |
| --- | --- | --- |
| Claude Code's `WebFetch` | Refused, with a message that points to `curl` or a web tool | Refused the same way: it runs in the session's own worker, which reaches only the model |
| Claude Code's `WebSearch`, and Codex's web search | Works: the model's provider runs the search | Works |
| `curl`, or another download in a command (`git clone`, `npm install`, Node's `fetch`), for either CLI | Fails: there is no route | Works, through the second worker |
| Exa, from the catalog | Works: Dispand calls it, not the runner | Works |
| Fetch, from the catalog | Not offered: it needs a [bare-install runner](bare-install.md) with `uv`, and a session on your subscription needs the container runner | Not offered |
| Browser | Works: it has a worker of its own; `http://localhost:<port>` is the session's worker | Works; `http://localhost:<port>` is the second worker, where a server a command started listens |

Codex has no fetch tool of its own: it reads a page with `curl` in a command.

## When a fresh sign-in is needed

The runners list shows **Sign-in needed** next to the runner. On your card, Dispand says `A fresh sign-in is needed.` and shows the `sign-in` command to run on the runner's machine. Once you sign in again, the card follows by itself. After a new Claude token it shows **Enroll my subscription** again: enroll again.

- A Claude setup token has no renewal. When it expires or is revoked, sign in again with `dispand-runner sign-in claude-code`. A new token is a new sign-in, so it ends the enrollment: enroll again after it.
- Codex renews its sign-in on its own, and stops trying after 3 failures in a row until you sign in again.

A chat, Job or workflow step that needs your subscription while it waits for a new sign-in pauses at once and keeps your message. The chat and the Job's page say which subscription, on which runner, and link to **How to sign in again**. Once the runner reports that your subscription serves again, the step goes on by itself. Other people who read the chat see only the Job's line.

If the new sign-in ended your enrollment (a new Claude token always does), the notice asks you to enroll again, with **Enroll my subscription**. Once you enroll the same CLI on the same runner, the step moves to your new enrollment and goes on by itself. If you chose **Stop using my subscription**, enrolling again does not restart old work: the chat or the Job's page offers **Continue**, and the step goes on only when you choose it. A step never moves to another person's subscription, another runner or the workspace's model key.

## Pauses

Before each model request Dispand checks that the grant, the person and the enrollment still hold. A grant lasts at most 5 minutes. If a check fails, the step pauses, and the chat and the Job's page say why. For example:

| Message | Meaning |
| --- | --- |
| **Paused: its enrollment ended or was replaced** | The enrollment was stopped or another person enrolled. |
| **Paused: its subscriber no longer has access** | The person left the workspace or lost access. |
| **Paused: its subscription needs a new sign-in on its runner** | The provider refused the sign-in, or its renewal stopped. It goes on by itself once you sign in again. |
| **Paused: its worker is gone** | Someone else answered a question in your step, and the sandbox that asked it ended before you chose **Continue with this answer**. |
| **Paused: its grant ended mid-turn; it goes on once its worker is gone** | The grant ended during a turn. |

If someone else answers a question in your personal step, the step goes on with your subscription only once you choose **Continue with this answer**. An agent's answer never continues it.

If the sandbox ends while the step waits for your own answer, or after you answered, the step goes on in a new sandbox with your answer, as any step does when its session is lost (see [An answer may already have been acted on](troubleshooting.md#an-answer-may-already-have-been-acted-on)). Steps an earlier version paused with **Paused: its worker is gone** for this reason go on too: a chat with your next message, a Job when Dispand restarts.

## Steered conversations

A chat or Job on your subscription becomes steered in the same cases as on the workspace's model key, for example when an agent that can't change the workspace answers its consult ([Steered Jobs](../inbox/permissions.md#steered-jobs)). It goes on, still on your subscription: its sandbox ends and it continues in a new one with the answer and anything it was owed. From then on every change and every tool action asks you, and nothing is remembered. An approval you gave just before the switch may already have run: Dispand says so in the conversation, and the agent asks again before it acts (see [An answer may already have been acted on](troubleshooting.md#an-answer-may-already-have-been-acted-on)).

## See your usage

Open the account menu and choose **Your usage**. It shows only your own subscriptions in this workspace, one block per subscription, with its CLI and runner, so two subscriptions of one provider are told apart, and your own Private model keys ([Private harnesses](../agents/harnesses.md#private-and-workspace-harnesses) on a provider's API).

- **Limits** comes first. For each usage window it shows what is left, when it resets, and, when its next reset is known and you set no limit on it, an even-pace mark: where you would be if you used it evenly. On a window with a limit the bar shows one mark instead, taller than the pace mark: the limit, where your use would reach it. Select a window for its exact reset time, when a runner first reported that figure, and a reminder that your provider counts your use outside Dispand too. **Sign in again on its runner** and **No limits reported yet** have their own words.
- If one ChatGPT account is enrolled on several runners, they share its figures: each window shows the latest report among them, with its own time. A Claude subscription's figures are kept per sign-in, so each runner shows its own.
- A limit on your own subscription is yours per CLI, not per account: it holds on every runner where you enrolled that CLI, and still holds after a new sign-in. If you use two accounts with one CLI, they share one limit. It never applies to anyone else.
- **Tokens** and **Costs** show what your work in Dispand used, over **This month** or the last 7, 30 or 90 days, as a chart by day and rows by subscription and model (tokens in, of which cached, and out) or by day. **Costs** is that work's value at list price: your subscription includes it, you aren't charged for it, and no budget counts it. A removed subscription keeps its rows here. A Private harness has no usage windows under **Limits**, since its provider bills your key; under **Tokens** and **Costs** it has its own rows, valued at its prices, and a removed one reads **Removed harness**. No budget counts it either. Days no longer kept say **Not kept**.
- The provider and **Subscription or harness** choices stay as you switch between the three.

The Spending page shows the workspace's share of subscription use; see [Budgets](../automate/budgets.md).

## Stop before you use it all

Under each window on **Your usage**, **Dispand stops at** sets the share at which Dispand stops using that subscription: **Off**, or **50% used** up to **90% used**, in tens. It counts what is used, while the row above it says what is left. It is off until you set it, and it saves at once.

- Your provider counts all your use of the subscription, here and elsewhere, so a window can fill without Dispand. Dispand stops at the share you pick and keeps the rest for you.
- It checks before each turn. A turn already under way finishes first, so use can go a little past the limit.
- A window at or past its limit says **Past your limit: Dispand waits until** its reset, on the **Dispand stops at** line, after the select (under it on a phone). A window with no reset time can't hold work, and says so; a limit you already set stays in its select, where you can change or remove it.
- Past the limit, a Job's step waits. Its page says **Waiting: your Claude subscription's 5-hour window is past the 80% you set**, and when it goes on: at the reset, or as soon as you raise the limit or switch it off. Anyone else who opens the Job reads only that it waits for its owner's subscription limit and when it goes on, with no figure.
- In a chat you started, the reply is replaced by a notice that names the window, your limit and your use. **Continue anyway** lets that conversation use your subscription until the window resets, past your limit; **Change the limit** takes you to **Your usage**. Your message stays where it is. The same notice appears when work that an agent consulted for this chat waits at your limit: it says that work in this chat waits, with the window and when it resets, and **Continue anyway** lets the chat and its consults go on. Only you see these buttons; anyone else who can open the chat sees a line saying it waits for its owner's subscription limit. In a chat that a workflow runs, the notice has no **Continue anyway**: it names the window and your limit, and **Change the limit** is there.
- Nothing moves to a paid key because of your limit. Only an agent whose model is chosen by a **Match tags** rule that allows workspace keys goes on to the next match, a workspace key included. The workspace's budgets then apply to it as to any use of a key.

The limit is yours per CLI: it holds on every runner and account where you enrolled that CLI, and no one else's work is affected by it.

## What stays private

The sign-in lives in a store only the runner's supervisor reads, apart from its configuration and model keys. No worker holds it. Dispand receives only which person, runner and sign-in are bound, never a token. It also receives how much of each of your plan's windows is used and when it resets, as your sessions see them: only you can read them, since they can count your use outside Dispand. Anyone who can open your Job or chat while it waits at your limit sees when it goes on, never the figures. Neither CLI's worker holds the subscription sign-in: each holds only a short-lived grant token (a request header for Codex, the OAuth token variable for Claude Code), which the relay checks with Dispand on every request. The second worker of [Internet access](#internet-access) holds neither. The runner's relay passes only Codex `POST /responses` and Claude Code `POST /v1/messages`.

A Job's page shows **Personal subscription** on each step that runs on one, and its cost reads **Included in your subscription**, or `Included in <name>'s subscription` when it is someone else's. See [Model keys and machine logins](credentials.md) for the full picture and [Security model](../reference/security.md).
