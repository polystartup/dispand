---
title: Create and edit agents
description: Create an agent, set its harness, tools, skills, rights, memory and who it may ask, and learn why agents are deleted only through Stem or a plugin.
sidebar:
  order: 2
---

An agent is a system prompt on a harness, plus the tools, skills, tables and permissions it works with. Any member can create agents, and edit those open to the workspace. Only someone who holds **Install plugins** can change an agent's native plugins, and **Set budgets and limits** its spending limits. See [Teams and permissions](../workspace/people.md#teams-and-permissions).

You need a harness first. See [Harnesses](harnesses.md). Without one, the empty **Agents** page offers **Add a harness first**, which opens **Harnesses**, and the **New agent** page says **Add a harness first** with a **Go to harnesses** button.

:::tip
You can also ask [Stem](stem.md) to set an agent up. It proposes the agent, its tools and its triggers for you to approve.
:::

## Create an agent

1. Open the account menu, then **Agents**.
2. Choose **New agent**.
3. Under **Start**, choose **From scratch** for an empty agent, **From a template** for one of an installed plugin's agents (see [Agents a plugin brought](#agents-a-plugin-brought)), or **From an existing agent** for a copy of an agent you can read (see [Duplicate an agent](#duplicate-an-agent)).
4. Fill in the fields below. Only **Name** and a harness are required.
5. Choose **Create agent**. **Agents** opens, says **Agent saved.** and offers **Configure a manual workflow** as the next step. If the agent has more skills or runner tools than a CLI session takes, its own page opens instead and lists what is left out.

The agent page has five tabs: **Settings**, **Triggers**, **Jobs**, **Record** and **Memory**. The **Inbox** link on the page opens the Inbox filtered on this agent. Triggers are covered in [Triggers](../automate/triggers.md), Jobs and the **Record** tab in [Jobs](../automate/jobs.md).

## Settings

The **Settings** tab shows these fields in this order.

| Field | What it does | Limit |
| --- | --- | --- |
| **Name** | The agent's name. | 100 characters |
| **Description** | What it is for and when to consult it. Agents that may consult it read this. | 2,000 characters |
| **Who has access** | **Private** or **Workspace**; **Custom** later, in its dialog. Stem's page says why it is everyone's. See [Private agents](#private-agents). | |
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

Choose **Save** to apply your changes. Only what you changed is saved. On an agent that exists, **Who has access** is changed in its own dialog, without **Save**. If something you changed was also changed since you opened the page (by an approved proposal, for example), **Save** is refused and nothing is saved: open the agent again and redo your change.

:::note
Proposals and plugin views call the system prompt **Instructions**. It is the same field.
:::

### Model

Choose **Model** to pick what runs the agent, in three columns: **Harness**, **Models** and **Reasoning**. A model the list doesn't have goes in with **Custom model…**. Without a model of its own, the agent uses the harness's default model. Changing the harness clears the model and effort you chose. An agent's proposal that moves an agent to another harness shows this too: its card reads "the harness's default" for the model and effort. A proposal that leaves the model out keeps it. **Reasoning** is **Low**, **Medium** or **High**, or the harness's default. An OpenAI-compatible harness has no reasoning setting.

**Model** has two modes: **Fixed**, described above, and **Match tags**. With **Match tags**, the agent runs on any model that matches its tags, in four groups:

- **Class**: **Frontier**, **Premium**, **Standard**, **Economy** or **Lightweight**. Dispand keeps the list of models in each class, and updates it with each release.
- **Provider**: **Anthropic** or **OpenAI**.
- **Billing**: **Own subscription or key** (the subscription of the person whose work it is, enrolled on a runner, or their own Private model key: whoever starts it, or a schedule's owner unless its **Runs on** is **Workspace model key**; see [Triggers](../automate/triggers.md#schedule)) or **Workspace API** (the workspace's API keys, within its budgets). Both ticked, a person's own key still counts as theirs.
- **Harness**: the workspace's harnesses, by name. An OpenAI-compatible harness, or one that skips approvals, matches only when you select it here.

A model must match at least one tag in each group you use. A group left empty allows any option. Tick **Frontier** and **Premium** with **Anthropic**, for example, and the agent may run on Anthropic's Frontier and Premium models only.

Under the tags, the page counts the matches and how many are available now. Choose the count to list them: each says its model, harness, who pays and whether it is available. The list is yours: it shows your own subscriptions only. When the tags match only a subscription you haven't enrolled, the page says **Connect your subscription on a runner** and links to the runner. **Clear tags** removes every tag, and you can't save an agent with no tag. **Reasoning** applies to every match. **Preview chat** says where a conversation started now would run. If the page can't check the matches, it says so: choose **Try again**.

A runner tool runs only on its own runner. An agent on **Match tags** with runner tools is matched only on a harness whose runner has a copy of each of them: give it the copy on each runner it may run on (see [Plugins](../tools/plugins.md)). The page names each harness left out this way: "Not on {harness}: {tools} has no copy on its runner." You can't save it when no runner has a copy of each. A Job with no harness left fails and names the runner tools whose copy is missing.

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

**Native plugins** lists the plugins installed from a marketplace. In a container runner, this agent's conversations run each plugin you tick whole, its hooks and servers included, inside their sandbox. People who hold **Install plugins** tick them; everyone else reads the list.

**Remembered CLI permissions** lists the **Allow** and **Deny** rules saved when someone chose "Remember this for this and all future runs" on an approval. **Remove** a rule and it stops applying when the agent starts its next session. A **Workflow** rule decides the agent's [workflows](../automate/jobs.md#workflows): Allow runs them without asking, Deny turns them off.

### What its Jobs may do

Two rights, each with a scope:

- **Work on data**: its Jobs can read, total, add, change and delete rows, and [search the documents](../data/files.md#agents-search-your-documents) kept in them.
- **Change tables and fields**: its Jobs can create tables, rename them, and add, change and order fields. Deleting a table or a field, or changing a field's type, goes through a proposal a person approves. An agent with this right is one that "configures" the workspace: it can make proposals, and it is the only kind that gets the `/` command picker in chat.

An agent with **Change tables and fields** also has **After consulting an agent that can't change the workspace**: **Keep asking** (the default) or **Keep its own settings**. See [Tool permissions](../inbox/permissions.md#after-consulting-an-agent-that-cant-change-the-workspace).

Then choose **All tables** or **Only these tables** (up to 100). A table only managers can open is listed to managers only, with a **Managers only** badge, and **All tables** leaves it out: add it by name. See [Tables](../data/tables.md).

### Spending

The agent's budget and its limit per Job, or the workspace default. People who hold **Set budgets and limits** change them here with **Apply spending limits**; everyone else reads them. On Stem's page, they also get **Edit in Spending**, which opens the **Spending** page. See [Budgets and spending](../automate/budgets.md).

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

Choose it under **Who has access** when you create the agent. **Private** also says "Changes to its harness by a manager also apply." and, once you pick shared skills, names them: "It keeps using the workspace's shared skills ({skills}): colleagues' changes to them still apply." Later, whoever manages its access can [change who has access](#change-who-has-access): open a private agent to the workspace, or make an agent of the workspace private. An agent from a plugin stays open to the workspace, never private or open to a list: [make a private copy](#make-a-private-copy) instead, or unlink it from its plugin first. Stem is always the workspace's, and an agent a Job creates starts as the workspace's.

A private agent's Jobs are your private conversations, and only you are asked what it needs. You can consult it from your own private conversations, with other agents. A conversation in which it worked can't be shared. Only a [Private workflow](../workspace/who-has-access.md#workflows) of yours can use it: its steps list your private agents, and a Workspace workflow's don't.

It still follows the workspace's shared [skills](../tools/skills.md) and its [harness](harnesses.md): a colleague's change to a skill it uses, or a manager's change to its harness, applies to it. If a colleague deletes the skill, your agent loses it. Nobody is told, neither you nor the person who made the change. A tool that a skill adds this way uses your private account only after you allow it. See [Agents allowed to use it](../tools/tools.md#agents-allowed-to-use-it).

### Make a private copy

To have an agent for yourself and leave it as it is for colleagues who use it, make a private copy. It works on any agent you can open, your own private ones included, but not on Stem. If the agent names a table [only managers can open](../data/tables.md), only a manager can copy it. Its [harness](harnesses.md), and every harness its model rule names, must be one you can use, on a runner that is still paired: a colleague's Private harness or runner stays theirs.

1. On the agent's page, choose **Make a private copy**. The copy is made from what is saved: while the form has changes you haven't saved, the button is off and the page says "Save your changes first."
2. Read what stays behind: "Its triggers and Jobs, other people's private accounts and notes you can't read won't come along." If you can't install plugins and the agent has native plugins, it also says "Nor will its native plugins, which only someone who can install plugins grants." If the agent has its own budget or limit per Job, it says "A budget or limit per Job of its own won't come along either: the workspace's limits apply to the copy."
3. Change **Name of the copy** if you want. It starts as "{agent} (private copy)".
4. Choose **Make the copy**, or **Cancel**. **Escape** makes none either. The copy's page opens.

The copy is a new [private agent](#private-agents) of yours. The original stays as it is, and a later change to one doesn't reach the other. The copy has:

- the original's instructions, model, skills, tools, rights and permissions as they are saved: an action that asks before use still asks, and one that is off stays off;
- none of the original's [memory](memory.md), nor the commands you allowed it on your computer for good: it starts remembering nothing, and asks again;
- the workspace's shared accounts, and your own private ones. It asks you before it first uses a private account, even if you allowed the original. See [Agents allowed to use it](../tools/tools.md#agents-allowed-to-use-it);
- no budget or limit per Job of its own: it counts against the workspace's budget and takes the workspace's limit per Job. People who hold **Set budgets and limits** can set its own.

It runs as any new agent of yours does, never on the subscription of the original's owner. If a plugin brought the original, the copy's instructions are the plugin's followed by the original's additional instructions, and the plugin's updates don't change the copy.

### Duplicate an agent

**Duplicate** on an agent's page opens **New agent** with **From an existing agent** chosen and that agent picked; you can also pick any agent you can read there, except Stem. The name starts as "Copy of `<name>`". **Not copied** lists what stays behind: memory, Jobs and conversations, remembered approvals, budget, triggers, and native plugins unless someone who can install plugins makes the copy. Nothing is made until **Create agent**.

**Duplicate** makes a copy that keeps the original's **Who has access**: a copy of an agent of the workspace is the workspace's, a copy of your private agent is private, and a copy of a Custom agent is private to you, without its list ("Who has access: the copy is private to you"). It works on any agent you can open, but not on Stem, and on a private agent only for its owner. As for a private copy, its harnesses must be ones you can use. The copy is yours, holds what [a private copy](#make-a-private-copy) holds, and runs on your subscription. A copy of an agent of the workspace made from a plugin's template still follows that template, with the original's additional instructions: the plugin's updates reach it as they reach the original. The original's triggers don't come along.

[Stem](stem.md) and agents allowed to change the workspace's configuration can propose making an agent from a template, duplicating an agent or unlinking one from its plugin. Nothing happens until a person who could do it themselves approves; an agent a Job makes is the workspace's, so these proposals never make a private agent.

The card you approve shows what the agent would get: its tables and tools, the agents it may consult and the people it may ask, by name, and each action it would run without asking, with the values that let it run and those that stop it, in quotes. A copy's card counts the private agents and people it names that you can't see, without naming them.

### Change who has access

1. Under **Who has access**, choose **Change**. The dialog "Who has access to {agent}" offers **Private**, **Workspace** and **Custom**, each with what it means. On **Custom**, add the people and teams who can use it, edit it or manage its access (see [Who has access](../workspace/who-has-access.md#agents-and-triggers)). Without **Change**, you read who has access and whose the agent is.
2. Choosing **Workspace** for a private agent shows what opening does: "Everyone in the workspace will see its instructions, skills and tools, can change them, and can use it. Its triggers and past Jobs stay private, but managers will see in Audit what it did while it was private, and a chat of yours that consulted it shows those consults to whoever you share it with." If you have private triggers on it, it also says "Colleagues' changes to it will apply to your private triggers too, with your accounts." If the agent has memory, choose **Look through and clear it first** to open its **Memory** tab before you decide. The workspace will read every entry you leave. It never gets the entries you removed, nor the earlier versions of those you changed: opening deletes them. Choosing **Custom** for a private agent says the same of the people on its list: "The people on its list will see its instructions, skills and tools and can use it, and those who can edit it can change them." They read its memory too, and opening it to them deletes the same entries.
3. Choosing **Private** for an agent of the workspace says what stops: "What uses it keeps it: for anyone else, its triggers, workflows and the agents that consult it stop at their next use, saying why." It names the people who lose it, and what uses it that will stop for them. If you aren't its owner, it is private to its owner, not to you: "{agent} will be private to {owner}, who owns it, not to you."
4. Choose **Save access**, or **Cancel**.

Opened, each of its triggers stays private until its owner opens it (see [Private triggers](../automate/triggers.md#private-triggers)). What its past Jobs still wait for, your answers and approvals included, stays with them, and only you see it. If its **May consult** list names a private agent that not everyone can open, nothing is saved, and the dialog offers its ways out: change who can use this agent, or, if you manage that agent's access, open it too in the same save.

Made private, it runs only for its owner. Nothing that uses it is changed, and nothing is told by name: a colleague's trigger on it no longer shows in their list and starts nothing: what it receives waits for them, as for a [trigger on hold](../automate/triggers.md#when-you-can-no-longer-open-a-trigger), a scheduled workflow that uses it waits the same way, and a workflow run started by hand or a consult that uses it is refused at its next use with "This agent is private now, so it runs only for the person it is private to." Opening it again lets them all go on.

Once it is open, managers see in [Audit](../workspace/audit.md) the rows it and its Jobs wrote while it was private: when each Job started and ended, on which harness and runner, the tool actions it took, the agents it consulted and those that consulted it, with how each consult ended and the consulted Job's id. These rows hold names, ids and kinds, never what was said or read. A chat of yours that consulted it while it was private shows those consults, with their transcripts, to whoever you share the chat with.

Opening an agent gives nobody your private accounts, and gives the agent none it didn't have. See [Private and shared accounts](../tools/tools.md#private-and-shared-accounts).

### What managers see

People who manage the workspace see other people's private agents under the list of **Agents**, each as "Private, {person}'s" with when it was made, what it cost this month, its budget and its limit per Job, and **Delete**. They can't open one, and nothing else tells them its name, instructions or Jobs. **Delete** asks "Delete {person}'s private agent made {date}?": its triggers, its memory and its budget go with it, its Jobs still going stop, and this can't be undone. **Spending** counts it as "Private agent", where managers can set its budget and its limit per Job. In **Usage**, its calls are under "Private agent", without its harness or model. If its model has no list price, **Model prices** lists that model under its harness, so that managers can price it. Members aren't told that it exists: in **Usage**, its calls are under "Other".

A limit pauses a private agent's Jobs as any agent's. The item in the Inbox goes to its owner, not to the managers, who aren't told which Jobs paused, how much waits, nor since when. The owner can stop those Jobs, but only someone who holds **Set budgets and limits** raises the limit. In **Spending** on the agent's page, the owner reads each limit and who set it.

When its owner leaves the workspace, a private agent stops and stays, until the owner is back or a manager deletes it.

## Agents a plugin brought

An installed plugin's agents are templates. Any member makes agents from them, as many as they need: **New agent**, then **From a template**, pick one, give the agent its name and harness, and optionally its **Additional instructions**. The plugin's tables the template works on that don't exist yet are made with the agent, in one step ("Also creates the tables Clients and Matters."); if any part is refused, nothing is made. What the template needs that isn't set up yet (a tool, a skill, a table you can't make) is listed, and the agent is made without it: its tools start on **Ask** and a manager sets up the rest. A table only managers open is left out of a member's agent; a manager gives it. A private agent made from a template takes the plugin's instructions as its own and follows no plugin. Nothing is made from a plugin found to be malware. While an update of the plugin hasn't reached every agent of a template yet (one of them refused it), no agent is made from that template until a manager updates the plugin again.

An agent made from a plugin's agent follows it: the plugin alone writes its instructions and the skills it brings, and each update of the plugin brings them up to date. Everything else is yours: its name, harness, model, the other skills and tools you give it, and its **Additional instructions**, which the agent reads after the plugin's own. Changing the plugin's instructions, or taking away a skill it brings, is refused ("This comes from `<plugin>`: change it in Additional instructions, or unlink the agent from `<plugin>`.").

Its page says "Made from the template `<plugin>/<template>`. `<plugin>` keeps its instructions, skills and what it asks for up to date.", with **Unlink from `<plugin>`** and **Duplicate**. The plugin's instructions are shown read-only, folded to five lines with **Show all**; **Additional instructions** is the text you edit.

To make it fully yours, unlink it from the plugin: **Unlink from `<plugin>`**, then confirm in the dialog (**Keep it linked** closes it). Save your changes first: the button waits while the form has unsaved changes. Its instructions become the plugin's followed by your additional instructions, in one text you can edit, and the plugin's updates no longer change it. Unlinking can't be undone. See [Plugins](../tools/plugins.md).

## Delete an agent

An agent open to the workspace has no delete button. It goes away in two ways:

- Ask [Stem](stem.md) to delete it. Stem makes a proposal, and once a person approves it, the agent and its triggers are removed, other people's [private triggers](../automate/triggers.md#private-triggers) included. Its Jobs still going stop, its past Jobs stay, and the skills and tools it used stay. Its memory, and everyone's private memory with it, are erased for good: copy the agent's entries into another memory by hand first, and each person moves their own private entries (see [Move an entry](memory.md#move-an-entry)). This can't be undone.
- If a plugin brought the agent, remove the plugin and choose **Delete** for it.

An agent made from a plugin's agent is deleted like any other agent, through Stem, without removing the plugin: the plugin keeps its agent, and you can make a new agent from it.

The deletion is refused for Stem and for an agent a workflow uses ("A workflow uses this agent."). A harness can't be deleted while an agent uses it: move or delete the agent first.

## Errors you may meet

- **Could not save the agent. Check the details and try again.** The save failed without a more precise reason. A field that is empty or too long shows its error under the field.
- A consult entry is refused when an agent that doesn't change the workspace would consult one that does: "Ops changes the workspace and Mail triage doesn't: an agent that doesn't change the workspace can't consult one that does."
