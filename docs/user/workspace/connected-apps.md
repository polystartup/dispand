---
title: Connected apps
description: Connect Claude or Claude Code to a Dispand workspace, see what you connected, and disconnect it at once. Make access tokens for scripts.
sidebar:
  order: 6
---

A connected app is an AI app, such as Claude or Claude Code, that you allowed to act in one
Dispand workspace as you. You connect it from the app; Dispand asks you to sign in and to choose
the workspace. **Connected apps** lists what you connected, and disconnects it at once.

:::note
A connected app reads and changes the workspace exactly as Stem would for you. When a change needs your
approval, the app asks for it in your Dispand **Inbox** and gives you its link: approve or decline it there.
Once you approve, Dispand makes the change itself, and the app learns your answer, and your reason if you
gave one, the next time it checks.
:::

## Connect an app

Dispand's address for AI apps is your Dispand address followed by `/mcp`, for example
`https://dispand.example.com/mcp`.

- In Claude Code, run `claude mcp add --transport http dispand https://dispand.example.com/mcp`,
  then `/mcp` in a session, and choose **Authenticate** for `dispand`.
- In Claude, add a custom connector with that address, then press **Connect**.

:::self-hosted
Claude connects from Anthropic's servers, so it needs your Dispand reachable from the internet
over HTTPS. Claude Code connects from your computer, so an address only that computer reaches
works too.
:::

Your browser opens Dispand's connection page. Sign in if Dispand asks you to, then check what it
shows:

- **Which app.** Claude and Claude Code are named. Any other app is named by its web address, and
  the name it gives itself only appears in quotes.
- **Where it sends you back.** An app that sends you back to a program on this computer says so:
  any program there can claim to be that app.
- **Workspace.** Only the workspaces you may open are offered. A workspace with no AI model yet
  can't be connected: a manager adds the model first.

Press **Connect** only if you started connecting in the app yourself, a moment ago. If someone sent you
the page, press **Cancel**. Connect Claude only for yourself: attached as a channel connector in
Claude Tag, everyone in that channel would act as you.

The connection request lasts an hour, in the browser that opened it. A page that says "You're all
set" or "This connection request can't be used" means: go back to the app and connect again.

## Conversations in the app

Each chat you hold with Stem in a connected app is one of your Stem conversations. It is listed
with your other conversations as **Stem, from** and the app's name, and only you see it. In Dispand
you can read it but not write in it: press **New conversation** to talk to Stem here. Dispand ends it when you
disconnect the app, or after 30 days without use.

## See and disconnect your apps

Open the account menu, then **Connected apps**. Each line says the app, the workspace, when you connected
it and when it was last used. An app you connected in several workspaces has one line for each.

Press **Disconnect** and confirm. The app loses access at once: its next call is refused, and the
app asks you to connect again. Changes it already made stay. The [Audit](audit.md) log records the
disconnection.

Dispand also ends a connection by itself when the app stops renewing its access for 30 days, and
when the app next calls after you lost access to its workspace.

While your organization can't be used (for example, until its plan is paid), its workspaces aren't
offered on the connection page, and its connections are hidden here: they can't act, and they come
back when the organization can be used again.

## Other people's connections

Managers and the owner also see **Other people's connections** in the workspace: each person's
apps there, with the same dates. A manager can disconnect any of them, for example when someone
leaves a project. The person sees it gone from their list.

## Access tokens

An access token lets a script read one workspace without you signing in. **Connected apps** lists
yours under **Access tokens**, below the AI apps. Each line says the token's name, its first
characters (like `dpt_k3J9…`), what it may read, when it ends and when it was last used.

Press **New token** and fill in:

- **Name**, up to 100 characters, so you know which script uses it, like Monthly report.
- **Workspace**: the one you are in. A token reads only that workspace.
- **What it may read**, at least one: **Jobs: status and results**, **Table rows**, and, for a
  manager, **Audit** and **Usage**. A token reads only what you may see yourself.
- **Ends**: 30 days, 90 days (the default) or 1 year.

Press **Make token**. Dispand shows the token once: press **Copy**, and keep it somewhere safe. Once you press
**Done**, it can't be shown again, and if you lose it, make another. A script sends it as
`Authorization: Bearer <token>`; the [Read API](../reference/api.md) says how to use it.

A Read-only person sees their tokens and can revoke them, but can't make one, and doesn't see the AI apps list. If the list can't be read again after a change, **Connected apps** keeps showing the older one and says it may be out of date: reload the page.

The token follows your role. If you become Read-only, it stops working, and it works again if you
become a member before it ends. When you lose access to the workspace, your tokens end with it.

Press **Revoke** and confirm: scripts using the token stop at once. Managers and the owner also see the
workspace's other people's tokens, by person, and can revoke them. The [Audit](audit.md) log records each
token made and revoked.
