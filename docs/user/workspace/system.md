---
title: System
description: What to check when something seems wrong in a workspace, from the scheduler and runner protocol versions to poll triggers whose latest poll failed.
sidebar:
  order: 5
---

**System** is a short page of health checks for the workspace. Open the account menu, then **System**. Managers and the owner see it. A member who opens its address sees "Only the workspace’s managers see this page." The page refreshes itself every 15 seconds.

If the server stops answering, the page keeps the last answer and says "Could not refresh: this is what the server answered at ...". Don't read what follows that message as live.

## Scheduler

The scheduler starts scheduled triggers and runs polls. The section shows "Last tick ... ago." while it works.

| What you see | Meaning and what to do |
| --- | --- |
| Last tick ... ago. | Healthy. |
| Last tick ... ago: schedules and polls aren’t running. Check the server’s logs. | No tick for more than 5 minutes. Schedules and polls are stopped. |
| The scheduler doesn’t run in the server process that answered. | This process runs no scheduler; another may. |

:::self-hosted
When the tick is stale, read the logs of the app container (`docker compose logs app`) and see [Telemetry and health](../self-hosting/telemetry.md) and [Troubleshooting](../self-hosting/troubleshooting.md). The same age is reported by `/api/health`.
:::

:::hosted
You can't read the server's logs. If the tick stays stale, contact support: see [The hosted service](../reference/hosted-service.md#support).
:::

## Runners

The section says "This server speaks runner protocol N." and lists the workspace's runners with their status (**Online**, **Offline** or **Needs an update**) and the last protocol they reported ("Last recorded protocol N", or "Never connected").

The server takes runners on its own protocol and on the older ones it still supports. A runner on an older protocol than that, or on a newer one than the server's, can't connect and shows **Needs an update**. To update it, open the account menu, then **Harnesses**, then the **Runners** tab: a banner there gives the commands that run the runner built for this server. See [Update a runner](../runners/update.md). For an offline runner, see [Troubleshooting runners](../runners/troubleshooting.md). With no runner the page says "This workspace has no runner."; add one in [Add a runner](../runners/add.md).

## Failing polls

Lists each enabled Poll trigger whose latest finished poll failed ("The latest poll of 2 poll triggers failed."), as the trigger name and its agent, why it failed ("Failed: ...") and the time. Choose a row to open the agent. When no poll failed, the section says "No poll trigger’s latest poll failed."

The reason is the tool's error or what Dispand found wrong with its answer: fix the tool in [Tools](../tools/tools.md), or reconnect the account: [Gmail](../tools/gmail.md), [Microsoft 365](../tools/microsoft-365.md). The next successful poll clears the row. See [Triggers](../automate/triggers.md).
