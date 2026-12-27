---
title: Create and edit agents
description: Create an agent, set its harness, tools, skills, rights, memory and who it may ask, and learn why agents are deleted only through Stem or a plugin.
sidebar:
  order: 2
---

An agent is a system prompt on a harness, plus the tools, skills, tables and permissions it works with. Any member can create agents, and edit those open to the workspace. Only a manager can change an agent's native plugins and spending limits.

You need a harness first. See [Harnesses](harnesses.md). Without one, the empty **Agents** page offers **Add a harness first**, which opens **Harnesses**, and the **New agent** page says **Add a harness first** with a **Go to harnesses** button.

:::tip
You can also ask [Stem](stem.md) to set an agent up. It proposes the agent, its tools and its triggers for you to approve.
:::

## Create an agent

1. Open the account menu, then **Agents**.
2. Choose **New agent**.
3. Fill in the fields below. Only **Name** and a harness are required.
4. Choose **Create agent**. **Agents** opens, says **Agent saved.** and offers **Configure a manual workflow** as the next step. If the agent has more skills or runner tools than a CLI session takes, its own page opens instead and lists what is left out.

The agent page has five tabs: **Settings**, **Triggers**, **Jobs**, **Record** and **Memory**. The **Inbox** link on the page opens the Inbox filtered on this agent. Triggers are covered in [Triggers](../automate/triggers.md), Jobs and the **Record** tab in [Jobs](../automate/jobs.md).

## Settings

The **Settings** tab shows these fields in this order.

| Field | What it does | Limit |
| --- | --- | --- |
| **Name** | The agent's name. | 100 characters |
| **Description** | What it is for and when to consult it. Agents that may consult it read this. | 2,000 characters |
| **Who has access** | **Private** or **Workspace**. Not on Stem's page. See [Private agents](#private-agents). | |
| **Model** | **Fixed**: the harness, model and reasoning effort that run it. **Match tags**: the models it may run on. See below. | |
| **Skills** | Skill packages the agent can use. | |
| **Tools** | The tools it may call. | |
| **Native plugins** | Marketplace plugins that run whole for this agent. Shown once the agent exists. | |
| **Remembered CLI permissions** | Rules saved from earlier approvals. Shown once the agent exists. | |
| **What its Jobs may do** | Rights on data and tables. | 100 tables |
| **Spending** | The agent's budget and limit per Job. Shown once the agent exists. | |
| **Learns** | Where its Jobs may write memory. | |
| **May consult** | Which agents it may ask. | 50 agents |
| **May escalate** | Which people it may ask. | 50 people |
| **Prefer to ask agents over humans** | Shown only when it may both consult and escalate. | |
| **System prompt** | What the agent is and how it works, sent at the start of every session. | 100,000 characters |

Choose **Save** to apply your changes. Only what you changed is saved. On an agent that exists, **Who has access** applies as you confirm it, without **Save**. If something you changed was also changed since you opened the page (by an approved proposal, for example), **Save** is refused and nothing is saved: open the agent again and redo your change.

:::note
Proposals and plugin views call the system prompt **Instructions**. It is the same field.
:::

### Model

Choose **Model** to pick what runs the agent, in three columns: **Harness**, **Models** and **Reasoning**. A model the list doesn't have goes in with **Custom model…**. Without a model of its own, the agent uses the harness's default model. Changing the harness clears the model and effort you chose. An agent's proposal that moves an agent to another harness shows this too: its card reads "the harness's default" for the model and effort. A proposal that leaves the model out keeps it. **Reasoning** is **Low**, **Medium** or **High**, or the harness's default. An OpenAI-compatible harness has no reasoning setting.

**Model** has two modes: **Fixed**, described above, and **Match tags**. With **Match tags**, the agent runs on any model that matches its tags, in four groups:

- **Class**: **Frontier**, **Premium**, **Standard**, **Economy** or **Lightweight**. Dispand keeps the list of models in each class, and updates it with each release.
- **Provider**: **Anthropic** or **OpenAI**.
- **Billing**: **User subscription** (the subscription of the person whose work it is, enrolled on a runner: whoever starts it, or a schedule's owner unless its **Runs on** is **Workspace model key**; see [Triggers](../automate/triggers.md#schedule)) or **Workspace API** (the workspace's API keys, within its budgets).
- **Harness**: the workspace's harnesses, by name. An OpenAI-compatible harness, or one that skips approvals, matches only when you select it here.

A model must match at least one tag in each group you use. A group left empty allows any option. Tick **Frontier** and **Premium** with **Anthropic**, for example, and the agent may run on Anthropic's Frontier and Premium models only.

Under the tags, the page counts the matches and how many are available now. Choose the count to list them: each says its model, harness, who pays and whether it is available. The list is yours: it shows your own subscriptions only. When the tags match only a subscription you haven't enrolled, the page says **Connect your subscription on a runner** and links to the runner. **Clear tags** removes every tag, and you can't save an agent with no tag. **Reasoning** applies to every match. **Preview chat** says where a conversation started now would run. If the page can't check the matches, it says so: choose **Try again**.

Each Job or conversation takes the first available match when it starts, your subscriptions first, and keeps it to the end. When no match can take it (busy, offline or signed out), it waits for the first one that can. See [Sessions at once](harnesses.md#sessions-at-once). To go back to one model, choose **Fixed**.

### Skills

Lists the workspace's skills, each with a checkbox: tick the ones the agent uses. With none, the page says "No skills yet." and links to adding one, in a new tab so what you typed stays here. Skills that a plugin brought say "From the plugin" and its name. See [Skills](../tools/skills.md).

### Tools

Choose **Add a tool** to give the agent a tool. When the workspace has no tool, the page links to **Add an MCP server**, in a new tab so what you typed stays here. A tool that a skill requires shows "from skill" and the skill's name, and can't be removed on its own. See [Tools](../tools/tools.md).

Each tool lists its actions. For each action you can:

- switch it on or off. A disabled action stops at once. A re-enabled one is available in a new CLI session;
- switch **Ask before use** on, so a person must approve each call. See [Tool permissions](../inbox/permissions.md).

A tool added since the last save says "Save the agent to choose which of its actions ask before use." until you save.

A CLI session gets at most 50 skills and 20 runner tools. If the agent has more, the form lists the ones that will be left out in red text under **System prompt**.

### Native plugins and remembered CLI permissions

**Native plugins** lists the plugins installed from a marketplace. In a container runner, this agent's conversations run each plugin you tick whole, its hooks and servers included, inside their sandbox. Managers tick them; members read the list.

**Remembered CLI permissions** lists the **Allow** and **Deny** rules saved when someone chose "Remember this for this and all future runs" on an approval. **Remove** a rule and it stops applying when the agent starts its next session.

### What its Jobs may do

Two rights, each with a scope:

- **Work on data**: its Jobs can read, total, add, change and delete rows, and [search the documents](../data/files.md#agents-search-your-documents) kept in them.
- **Change tables and fields**: its Jobs can create tables, rename them, and add, change and order fields. Deleting a table or a field, or changing a field's type, goes through a proposal a person approves. An agent with this right is one that "configures" the workspace: it can make proposals, and it is the only kind that gets the `/` command picker in chat.

Then choose **All tables** or **Only these tables** (up to 100). A table only managers can open is listed to managers only, with a **Managers only** badge, and **All tables** leaves it out: add it by name. See [Tables](../data/tables.md).

### Spending

The agent's budget and its limit per Job, or the workspace default. Managers change them here with **Apply spending limits**; members read them. On Stem's page, managers also get **Edit in Spending**, which opens the **Spending** page. See [Budgets and spending](../automate/budgets.md).

### Learns

Choose where its Jobs may write what they learn:

- **Its own memory**: kept for its next Jobs.
- **Its tables' memory**: kept for every agent working on those tables. Needs **Work on data**.
- **The workspace's memory**: steers every agent of the workspace.

See [Memory](memory.md).

### May consult, May escalate

Each is **Disabled**, **Auto** or **Whitelist**. See [When agents ask agents or people](asking.md).

## Private agents

An agent is open to the workspace, or private to its owner: the person who created it.

- **Workspace**, the default: "Everyone in the workspace can see, change and use this agent."
- **Private**: "Only you see, change and use this agent, its triggers and its Jobs."

Choose it under **Who has access** when you create the agent, or later on its page. When you create one, **Private** also says "Changes to its harness by a manager also apply." and, once you pick shared skills, names them: "It keeps using the workspace's shared skills ({skills}): colleagues' changes to them still apply." Only the agent's owner can change it. For anyone else the choice is off. Stem is always open to the workspace, and so is an agent an agent's Job creates, until its owner makes it private.

A private agent's Jobs are your private conversations, and only you are asked what it needs. You can consult it from your own private conversations, with other agents. A conversation in which it worked can't be shared. No workflow can use it, not even one of yours.

It still follows the workspace's shared [skills](../tools/skills.md) and its [harness](harnesses.md): a colleague's change to a skill it uses, or a manager's change to its harness, applies to it. Nobody is told, neither you nor the person who made the change. A tool that a skill adds this way uses your private account only after you allow it. See [Agents allowed to use it](../tools/tools.md#agents-allowed-to-use-it).

### Make an agent private

1. Choose **Private** under **Who has access**.
2. Read what it does: "Only you will see, change and use it. Colleagues' consults end, their triggers on it stop, and it leaves its plugin." It also says "Changes to its harness by a manager also apply." If the agent uses shared skills, it names them, each a link that opens in a new tab: "It keeps using the workspace's shared skills ({skills}): colleagues' changes to them still apply." To avoid that, choose **Keep it open** and remove or replace those skills first.
3. Choose **Make it private**, or **Keep it open**. **Escape** keeps it open too.

It applies at once:

- its triggers become private, each to its own owner. A colleague's trigger on it stops and stays, and goes on if you open the agent again and they still have it;
- it leaves the **May consult** lists of the agents others can open, and what those were waiting to hear from it ends without an answer;
- if a plugin brought it, it leaves the plugin: updates no longer change it, removing the plugin leaves it, and opening it again doesn't bring it back in;
- it stops working for everyone else. Colleagues can still read the conversations they had with it, but not write in them, and a message that waited isn't sent;
- the workspace's Jobs it was working on stop, with "{agent} is private now: only its owner uses it.", and save nothing to its memory or settings. A session that runs in Claude Code or Codex may finish the reply it was writing, but it loses the agent's tools and saves nothing to the agent. The Jobs it ran for the workspace before stay readable by the workspace;
- one of those Jobs that waits for an answer stops too, and its question or approval leaves the Inbox of the person it asked;
- an open Inbox item about its budget or its limit per Job goes to you, and leaves the managers' Inbox.

If you had shared a conversation with it, stop sharing it to go on. An agent that a workflow uses can't be made private ("A workflow uses this agent."): change the workflow first.

### Open an agent to the workspace

1. Choose **Workspace** under **Who has access**.
2. Read what opening shows: "Everyone in the workspace will see its instructions, skills and tools, can change them, and can use it. Its triggers and past Jobs stay private, but managers will see in Audit what it did while it was private, and a chat of yours that consulted it shows those consults to whoever you share it with." If you have private triggers on it, it also says "Colleagues' changes to it will apply to your private triggers too, with your accounts."
3. If the agent has memory, choose **Look through and clear it first** to open its **Memory** tab before you decide. The workspace will read every entry you leave. It never gets the entries you removed, nor the earlier versions of those you changed: opening deletes them.
4. Choose **Open to the workspace**, or **Keep it private**.

Each of its triggers stays private until its owner opens it on its own page (see [Private triggers](../automate/triggers.md#private-triggers)). What its past Jobs still wait for, your answers and approvals included, stays with them, and only you see it. Private agents leave its **May consult** list, since the workspace can't open them, and its requests that wait on those agents are dropped: the dialog says how many there are as you read it. If more wait by the time you confirm, they are dropped too.

Once it is open, managers see in [Audit](../workspace/audit.md) the rows it and its Jobs wrote while it was private: when each Job started and ended, on which harness and runner, the tool actions it took, the agents it consulted and those that consulted it, with how each consult ended and the consulted Job's id. These rows hold names, ids and kinds, never what was said or read. A chat of yours that consulted it while it was private shows those consults, with their transcripts, to whoever you share the chat with.

Opening an agent gives nobody your private accounts, and gives the agent none it didn't have. See [Private and shared accounts](../tools/tools.md#private-and-shared-accounts).

### What managers see

People who manage the workspace see other people's private agents under the list of **Agents**, each as "Private, {person}'s" with what it cost this month, its budget and its limit per Job, and **Delete**. They can't open one, and nothing else tells them its name, instructions or Jobs. **Delete** asks "Delete {person}'s private agent?": its triggers, its memory and its budget go with it, its Jobs still going stop, and this can't be undone. **Spending** counts it as "Private agent", where managers can set its budget and its limit per Job. Members aren't told that it exists: in **Usage**, its calls are under "Other".

A limit pauses a private agent's Jobs as any agent's. The item in the Inbox goes to its owner, not to the managers, who aren't told which Jobs paused, how much waits, nor since when. The owner can stop those Jobs, but only a manager raises the limit. In **Spending** on the agent's page, the owner reads each limit and who set it.

When its owner leaves the workspace, a private agent stops and stays, until the owner is back or a manager deletes it.

## Agents a plugin brought

When a plugin update changes a field you edited yourself, the page lists it under **Plugin changes**. Open **Yours and the plugin's** to compare the two values, then choose **Keep mine**, **Take the plugin's** or **Let Stem deal with it**. A value Stem suggests waits for your Approval in the Inbox, where you choose **Accept Stem's** or **Keep mine**. See [Plugins](../tools/plugins.md).

## Delete an agent

An agent open to the workspace has no delete button. It goes away in two ways:

- Ask [Stem](stem.md) to delete it. Stem makes a proposal, and once a person approves it, the agent and its triggers are removed, other people's [private triggers](../automate/triggers.md#private-triggers) included. Its Jobs still going stop, its past Jobs stay, and the skills and tools it used stay. Its memory, and everyone's private memory with it, are erased for good: copy the agent's entries into another memory by hand first, and each person moves their own private entries (see [Move an entry](memory.md#move-an-entry)). This can't be undone.
- If a plugin brought the agent, remove the plugin. Such an agent can't be deleted on its own.

The deletion is refused for Stem and for an agent a workflow uses ("A workflow uses this agent."). A harness can't be deleted while an agent uses it: move or delete the agent first.

## Errors you may meet

- **Could not save the agent. Check the details and try again.** The save failed without a more precise reason. A field that is empty or too long shows its error under the field.
- A consult entry is refused when an agent that doesn't change the workspace would consult one that does: "Ops changes the workspace and Mail triage doesn't: an agent that doesn't change the workspace can't consult one that does."
