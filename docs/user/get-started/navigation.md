---
title: Getting around
description: The sidebar, search with Ctrl/Cmd+K, the Inbox, pinned pages, Conversations and the account menu, and which roles see which entries.
sidebar:
  order: 4
---

The app has a sidebar on the left and the page you are on beside it. The sidebar holds search, a way to start a conversation, the Inbox, pinned pages and your conversations. Everything else is in the account menu at the bottom of the sidebar. On a narrow screen, such as a phone, the menu button at the top left opens the sidebar.

In the sidebar and the phone header, violet, blue and teal blades spread from the last **d** in Dispand. Look for the **d** and its blades in your browser tab or on your home screen. If a page takes a moment to open, the blades spread and gather above the loading message. They stay still if you turn on reduced motion on your device.

## The sidebar

From top to bottom:

1. Search, the magnifier at the top beside the Dispand name. Press **Ctrl+K** (**Cmd+K** on a Mac) from any page.
2. **New conversation**. It opens a conversation with Stem. To talk to another agent, use the button by the message box that shows the agent and model. See [Chat with agents](../agents/chats.md#start-a-conversation).
3. **Inbox**, with the number of items waiting for you. See [The Inbox](../inbox/inbox.md).
4. Your **pinned pages**. See [Pages](../data/pages.md).
5. **Conversations**.
6. The account menu, showing your name.

**New conversation** has an outline. When you open the **Inbox**, a pinned page or a conversation, a filled background marks the current item.

### Search

Search covers the whole workspace. Results are grouped as Pages, Agents, Workflows, **Go to**, Memory, Plugins, Tools, Skills, Harnesses, Runners, People, Data structures, **Help**, **Your conversations** and **Conversations shared by others**. Pages, Agents, Workflows and the others list records by name, the workflows you may open included. People results show for managers only. **Help** lists up to five pages of this guide that hold the words, opened on the **Help** page. **Go to** lists destinations: the **Inbox**, **Help**, the account menu entries described below and their tabs and parts: **Runs** and **Workflow starts** under Workflows, **Discover** and **Installed** under Plugins, **Agent triggers** and **Agent Jobs** under Agents. A tab or part shows the entry it belongs to beneath its name. **Agent triggers** and **Agent Jobs** open the agent list: they are tabs of each agent. Pick a result to open it.

### Inbox

The **Inbox** row shows a count of what waits for you: Questions, Approvals, proposals, failed runs and setup steps. If the count can't be loaded, the row shows a red dot instead. You turn on browser notifications in **Your profile**. See [Notifications](../inbox/notifications.md).

### Pinned pages

On a page, choose **Pin**, or **Pin to sidebar** in its menu, and it appears in your sidebar. Other people's sidebars don't change.

### Conversations

A menu at the top of the list chooses whose conversations it shows:

- **Yours** (the default): your own conversations.
- **Shared by others**: the conversations others shared with the workspace.
- An agent: its conversations and Jobs that you can open, running first, then waiting, then recent. Agents at work are listed first, with a green dot and how much of their work under way you can open. Past eight agents, a search field heads the menu.

The menu lists only agents you can open: a teammate's private agent never appears. In an agent's list, each row says what started it (a conversation, a trigger, a schedule, a consulting agent or a workflow) and, if it isn't yours, whose it is. It opens on its page, live, which you can read but not change unless it is yours. The list refreshes every few seconds while something runs. The sidebar remembers your choice on this device, and forgets it when you sign out.

Each conversation shows its state:

| State | Meaning |
| --- | --- |
| Needs approval | An Approval waits for you. |
| Needs an answer | A Question waits for your answer. |
| Failed | The work failed. |
| Working | The agent is working. |
| Completed | The agent finished its reply, or the work ended. |
| Paused | A checkpoint, a budget or a limit per Job holds it. |
| Queued | It waits for a free session on its harness. |
| Stopped | It was stopped. |
| Waiting | It waits for an answer from someone else, a person or a consulted agent. |
| Idle | The conversation is open, and none of the states above applies. |

**Show More** lists more rows. Under **Yours**, **View All** opens **Your work**, which lists your runs. See [Private and shared conversations](../agents/conversations.md) and [Jobs](../automate/jobs.md).

## The account menu

Choose your name at the bottom of the sidebar. The menu shows, in order:

1. Your name and e-mail address.
2. **Your profile**: a page with a free-text description (up to 1,000 characters) of what you know and can answer, which agents in every workspace you belong to read to decide whether to ask you, then **Notifications**, what you hear about and how, and your password.
3. Two icon buttons side by side, for the theme (**System**, **Light** or **Dark**) and the language (**Browser's language**, **English** or **Français**). Your language choice is saved with your account.
4. The workspace entries in the table below.
5. **Help**. This user guide, for the version your Dispand runs, shipped with it: no internet needed. It lists the pages by section, **Search the guide** finds the pages whose title, description or text holds your words, and a page opens in the app, its links to other pages too. **Ask Stem** beside it starts a conversation with Stem, about the page you are reading. The guide is in English, whatever the language of the app.
6. **Sign out**.

:::hosted
Above the workspace entries, the menu shows the current workspace's name, marked **Current workspace**: choose it to switch workspace. Below them, the organization owner sees **Billing**. See [Organizations and workspaces](../workspace/organizations.md).
:::

### Workspace entries

| Entry | What it opens | Who sees it |
| --- | --- | --- |
| **Your work** | Your own runs. See [Jobs](../automate/jobs.md). | Everyone |
| **Agents** | The agent list and editor. See [Create and edit agents](../agents/agents.md). | Everyone |
| **Data** | Two tabs, **Tables** and **Memory**. See [Tables](../data/tables.md) and [Memory](../agents/memory.md). | Everyone |
| **Workflows** | Workflows, which chain steps behind a button, a chat or a schedule, and their runs. See [Workflows](../automate/workflows.md). | Everyone |
| **Pages** | Pages built by agents and your widget pages. See [Pages](../data/pages.md). | Everyone |
| **Audit** | The record of changes to the workspace. See [Audit](../workspace/audit.md). | Managers |
| **Plugins** | Four tabs: **Discover** and **Installed** for plugins, then **Tools** and **Skills**. See [Plugins](../tools/plugins.md), [Tools](../tools/tools.md) and [Skills](../tools/skills.md). | Everyone. Managers add tools and install plugins; members can add skills |
| **Harnesses** | Two tabs, **Harnesses** and **Runners**. Under the harness list, the **Sessions at once**, **Files** and **Permissions** sections. See [Harnesses](../agents/harnesses.md), [Runners](../runners/index.md), [Files](../data/files.md) and [Tool permissions](../inbox/permissions.md). | Everyone sees it; managers configure; the owner sets the files quota |
| **People** | People, their roles and invitations; for the owner, also data retention. See [People and roles](../workspace/people.md) and [Data retention](../workspace/retention.md). | Everyone; members see only **Teams** |
| **Spending** | Spend, budgets, limits and prices. See [Budgets and spending](../automate/budgets.md). | Everyone sees it; managers change it |
| **Connected apps** | The AI apps you connected, such as Claude, and for managers other people's in the workspace. Also where you make access tokens for scripts. See [Connected apps](../workspace/connected-apps.md). | Everyone; managers also see other people's |
| **System** | The scheduler, runners and failing polls. See [System](../workspace/system.md). | Managers |

:::tip
Search finds any of these entries by name. Press **Ctrl+K** or **Cmd+K**, type, and press **Enter**.
:::

## Your profile and routing

The text in **Your profile** matters beyond you. An agent that may escalate a question sees the profiles of the people it may ask, and uses them to choose whom to ask. With **May escalate** set to **Auto**, it may ask any member who has a profile. A line such as "I approve invoices and answer questions about suppliers" helps. See [When agents ask agents or people](../agents/asking.md).

## What you may not see

- If **Audit** or **System** is missing, none of your teams holds **Read the Audit** or **Change workspace settings**. Only Admins change what a team can do: ask one. See [Teams and permissions](../workspace/people.md#teams-and-permissions).
- If you are signed in but have no workspace, the app says "No workspace yet" and tells you whom to ask to add you.

:::hosted
If the organization has no active subscription, the app shows "Organization unavailable" with **See what to do**, which leads to that organization's Billing page. The workspace switcher still shows, so you can open a workspace of another organization you belong to. See [Plans and billing](../workspace/billing.md).
:::

## Reading someone else's conversation

A conversation another person shared opens for you to read, not to write in. While it goes on, a line above the message box says that only that person can send messages in it. See [Private and shared conversations](../agents/conversations.md).

## Next

Meet the built-in assistant in [Stem](../agents/stem.md), or set up your first agent with [First steps](first-steps.md).
