---
title: Connected apps
description: See the AI apps you connected to a Dispand workspace, and disconnect one at once.
sidebar:
  order: 6
---

A connected app is an AI app, such as Claude or Claude Code, that you allowed to act in one
Dispand workspace as you. **Connected apps** lists what you connected, and disconnects it at once.
It appears in the account menu once you have a connection.

:::note
A connected app reads and changes the workspace exactly as Stem would for you. When a change needs your
approval, the app asks for it in your Dispand **Inbox** and gives you its link: approve or decline it there.
Once you approve, Dispand makes the change itself, and the app learns your answer, and your reason if you
gave one, the next time it checks.
:::

## Conversations in the app

Each chat you hold with Stem in a connected app is one of your Stem conversations. It is listed
with your other conversations as **Stem, from** and the app's name, and only you see it. In Dispand
you can read it but not write in it: press **New** to talk to Stem here. Dispand ends it when you
disconnect the app, or after 30 days without use.

## See and disconnect your apps

Open the account menu, then **Connected apps**. Each line says the app, the workspace, when you connected
it and when it was last used. An app you connected in several workspaces has one line for each.

Press **Disconnect** and confirm. The app loses access at once: its next call is refused, and the
app asks you to connect again. Changes it already made stay. The [Audit](audit.md) log records the
disconnection.

Dispand also ends a connection by itself when the app stops renewing its access for 30 days, and
when the app next calls after you lost access to its workspace.

While your organization can't be used (for example, until its plan is paid), its connections are
hidden here: they can't act, and they come
back when the organization can be used again.

## Other people's connections

Managers and the owner also see **Other people's connections** in the workspace: each person's
apps there, with the same dates. A manager can disconnect any of them, for example when someone
leaves a project. The person sees it gone from their list.
