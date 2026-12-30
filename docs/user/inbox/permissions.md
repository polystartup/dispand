---
title: Tool permissions
description: Choose which tool actions an agent may use, which ask first, what remembering an approval does, and the workspace-wide switches.
sidebar:
  order: 2
---

Each action of a tool is in one of three states for an agent: it **runs** without asking, it **asks** before each use, or it is **off**. This page shows where you set that, what each choice of remembering does, and what workspace-wide switches override it. For the Approval card itself, see [The Inbox](inbox.md).

## Set what an agent may use

Open the account menu, then **Agents**, then the agent. On its **Settings** tab, find **Tools**. Each tool has a summary such as "4 actions, 2 ask before use", with ", 1 off" when some are off. Open it to see its actions. Each action has two controls:

- A checkbox in front of the action's name. Unticked means off: the agent can't use the action, and a call is refused.
- A switch, **Ask before use**, shown when the action is enabled. On means the agent asks first. Off means it runs without asking.

Between the two, [limits](#limits-on-an-action) let some calls run and refuse others.

Under each action, one line says how it was used by this agent in the last 30 days:

- "Asked 41 times in 30 days: 41 allowed, 0 declined, by 2 people.": the Approvals the agent's Jobs asked for this action, how many were allowed and declined, and how many different people answered. An Approval nobody answered counts as asked only. When nobody has answered, or who did isn't known, the line leaves the people out.
- "Ran 120 times in 30 days without asking.": the calls its Jobs made of this action with nobody asked, whether they succeeded or failed.
- "Not used in 30 days.": neither happened.

The line follows the action's setting: how often it was asked about for one that asks, how often it ran for one that runs. When only the other happened, because the setting changed since, it says that instead. An action that is off now shows how often it was asked about before, or else how often it ran.

The numbers come from the Approvals and the [Audit](../workspace/audit.md) of the agent's Jobs. Everyone who can open the agent's page sees them, and Stem reads them too. **Private conversations count, but only as numbers**: the line never says who answered, what was asked or in which conversation. A command of the CLI itself (shell, files), a poll and a workflow run aren't counted.

On Claude Code and Codex, a call you allow with **Remember this decision** set to more than this call counts in both numbers: it was asked about, then ran under the remembered answer.

There is no line when Dispand can't know. A tool that runs on a runner is called there, so its calls without asking aren't counted: only its Approvals are. And an action that ran before Dispand recorded whether a call was asked about shows how often it ran only once those calls are more than 30 days old. When the organization keeps its Audit for less than 30 days ([Data retention](../workspace/retention.md)), calls without asking aren't counted for any action.

Ticking an action back on starts it at **Ask before use**. An action may say "read-only, according to the tool": that is what the tool's server declares, not something Dispand checks.

A tool you added says "Save the agent to choose which of its actions ask before use." until you save the agent. A tool that comes with one of the agent's skills says "from skill *name*".

Changes apply at once: disabled actions stop immediately. A re-enabled action is available in a new CLI session.

### Limits on an action

For a tool reached by a URL, you can say which calls of an action run without asking and which never run, by what the call contains. Under the action, open **Limits** (it reads "2 limits" once some are set). There are two lists, each with **Add** and at most three rules:

- **Run without asking when…**: while the action is set to **Ask before use**, a call runs without a question only if every rule here holds. When the action already runs without asking, this list is grey: "Applies when set to Ask."
- **Never when…**: a call is refused if any rule here holds, even when the action runs without asking or you allowed it for the run. Nobody is asked.

A rule is an argument of the action, a comparison and a value. Only the action's arguments that are a number or a text can have one:

- A number: "is at most" or "is at least".
- A text: "is one of" or "is not one of" (up to 20 values, separated by commas), or "ends with".

For example, "Run without asking when amount is at most 50" and "Never when to ends with @example.com". **Save limits** saves both lists.

What to know before you rely on them:

- A call missing one of these arguments, or with something unexpected (another type, an argument the action doesn't list), asks. This holds for **Never when…** too: a call it can't check asks, even when the action runs without asking.
- Limits look at one call at a time: an agent could split one payment into several smaller ones.
- What lets a call run is compared exactly, capitals included. What stops one ignores capitals and spaces around the text: "Never when…" with "is one of" or "ends with", and "Run without asking when…" with "is not one of".
- Addresses are checked only when the argument is one plain address: several addresses, or an address with a name, quotes or "mailto:", ask. This holds for an ending, and for a list of addresses that a call must not go to. Give those as plain addresses too, or every other call asks. A text that ends with what "Never when… ends with" names is refused, even when it is several addresses. Start the ending with the @, as "acme.com" also fits "other-acme.com".
- On a Claude Code or Codex session, both lists apply too: Dispand checks each call on the arguments it is made with, when the session would ask and again when the call reaches it. If the action runs without asking there, a call that **Never when…** can't check is refused, as that session can't ask.
- An action that is off, a Job that read outside text (such as a marketplace or a skill directory) and a call that uses a person's own account before they allowed the agent to use it still ask or refuse, even when the call fits **Run without asking when…**.
- A poll and a workflow's Tool step aren't an agent's calls: limits don't apply to them.

A call that asks although the action has limits says why on its card, such as "Asked because amount is above 50." A call a limit let run or refused says so in the Job's steps: "Ran without asking: within your limits." or "Refused by a limit: never when to ends with @example.com." When a limit let a call run and the tool's server asks for a confirmation, Dispand declines it, as for any call nobody approved.

Limits end when the agent no longer has the tool, when the tool points to another server, when the server stops listing the action or when the action's input changes. Under [strict permissions](#strict-permissions), they also end when a choice to run would. Dispand then asks, and the page shows the old rules: "These limits ended because the action's input changed. Set them again." Changing the action between run, ask and off keeps its limits, and so does a remembered answer.

Any member can set limits. Agents, Stem included, can't: not on their own, and not through a proposal you approve.

### Starting values

- A tool you add by hand: actions the server marks read-only start without asking. The others ask. An action the server also marks as reaching the open internet (`openWorldHint`), such as a web fetch, asks: what it sends out can carry what the agent read.
- A tool added from the catalog: only the actions the catalog lists as safe to run start without asking, whatever the server claims ([Tools](../tools/tools.md)).
- A tool an agent only gets through a skill asks for everything until someone changes it.
- A tool that a plugin update gives an existing agent asks for every action.
- An action that appears later in a tool's list asks.

### How long a setting holds

- **Off** stays off through address changes, changes of the tool's action list, and removing and re-adding the tool.
- A setting to run without asking falls back to asking when the agent no longer has the tool, when the tool points to another server (another address or transport, or another runner), or when the server stops listing the action. Changing only the key or the signed-in account at the same address doesn't reset it.
- **Ask** stays ask.
- A proposal can't turn an off action into one that runs. Only a person changing that action can. The message is "An action is disabled: change its permission explicitly before granting it."

Any member can change an agent's permissions.

## Remember a decision

When an agent asks to use a tool, the Approval card can have a **Remember this decision** group:

- **Just this call** (the default): the answer holds for this call only.
- **Remember this for this run only**: the answer holds until this run ends.
- **Remember this for this and all future runs**: the answer is saved on the agent. An **Allow** sets the action to run without asking. A **Deny** turns it off. The warning reads "This rule, with any command in it, shows on the agent's page, where everyone in the workspace can read it."

Not every choice is offered every time:

- For a tool, all future runs is offered only in a Job of the agent (not a workflow run), and only for a tool the agent chose or got with one of its own skills. Otherwise only this run is offered.
- For a rule of the CLI itself (below), both are offered.
- In a steered Job (below) nothing is remembered.
- When you [answer several Approvals in one go](inbox.md#several-approvals-for-the-same-action), nothing is remembered.

Only a manager can save an answer on an agent that names a [Managers only](../data/tables.md) table. Anyone else's answer for all future runs holds until this run ends.

Even **Allow** allows one exact call, once. A remembered Allow lets later calls run without a question. Those later calls then get no confirmation from Dispand when their server asks for one, as Google's servers do before sending mail or sharing: see [When the server asks for a confirmation](../tools/tools.md#when-the-server-asks-for-a-confirmation). If the tool or its permission changed since the question, remembering is refused with "This can't be remembered: the tool or its permission has changed since."

### Remembered CLI permissions

For agents on Claude Code or Codex, a rule the CLI itself asked about (for example a shell command) can also be remembered. The agent page lists them under **Remembered CLI permissions**, each as "*cli* · *decision*" with the rule and a **Remove** button. Removing a rule takes effect when the agent starts its next session. The list reads "No remembered CLI permissions." when empty. Any member can remove a rule, unless the agent names a **Managers only** table: then only a manager can. A Job can't.

For a Codex rule, the group is titled **Remember Allow** and says "Deny applies only to this call." Codex keeps only remembered Allows.

## Strict permissions

Managers can make remembered choices expire sooner. Open the account menu, then **Harnesses**. The **Permissions** section is on the **Harnesses** tab once at least one harness exists. Tick **Enable strict permissions**.

- **Off** (the default): a choice remembered for future runs holds until its tool is moved to another address or transport.
- **On**: it also holds only while the tool lists the same actions with the same schemas, its plugin stays at the same commit, its skill's files and its agent's configuration are unchanged, and the tool answers its listing. Otherwise it asks again. Turning it on makes the choices remembered while it was off ask again.

Switching it writes "Strict permissions switched on" or "Strict permissions switched off" in the [Audit](../workspace/audit.md). No agent or proposal can change it.

## Steered Jobs

A Job becomes **steered** when it receives text from outside the workspace: a skill directory search, a marketplace's entries, a plugin preview, a marketplace added, a community skill or plugin, a consult's answer, or a steered Job's question. A consult's answer steers the Job when the agent that answers lacks **Change tables and fields** and the agent that asked has it, or when the answering Job was steered itself. A steered Job's question steers the Job made to answer it. From then on its tools ask before every action, whatever was saved, **Run without asking when…** limits included, and offer no remembering. What **Never when…** refuses stays refused. The Audit records "Job steered: it asks before every change".

### After consulting an agent that can't change the workspace

An agent that can change the workspace (**Change tables and fields**) has one more choice on its page, on the **Settings** tab: **After consulting an agent that can't change the workspace**.

- **Keep asking** (the default): after such a consult, its tools ask before every action, as above, and on a runner each command of Claude Code or Codex asks too.
- **Keep its own settings**: after such a consult, its tools go on as their permissions and limits say, and on a runner Claude Code or Codex goes on in its harness's permission mode (for example **Bypass permissions**). What runs without asking still runs, so a Job nobody watches doesn't stop to wait.

Choosing **Keep its own settings** changes only that. The Job is still steered: every change through Dispand (tables, fields, rows, agents, triggers, memory) waits for a person's approval, and nothing is remembered. It may still consult other agents: the Job made for its question starts steered, and asks before every action unless that agent keeps its own settings too. Only that Job answers it: the question doesn't show in the other Jobs' inboxes. And if the Job also gets text from the skill directory, a marketplace or a community skill, or the consulted agent's own Job did, its tools ask before every action again: on a runner, its session stops and goes on in a new session where every command asks.

Any member can change it, unless the agent names a **Managers only** table: then only a manager can. Agents, Stem included, can't: not on their own, and not through a proposal you approve. A new agent, a copy, an agent made from a plugin's template or one brought in with a workspace import starts at **Keep asking**, and so does an agent that loses **Change tables and fields**. Changing it applies at once to its Jobs already steered. Going back to **Keep asking** applies to Dispand tools at once and to the CLI's own commands from the next message; to stop a Job now, stop it.

## Workspace-wide switches

Each action also has a switch on the tool's own page. Open the account menu, then **Plugins**, then the **Tools** tab, and open the tool. Under **Actions (n)**, each action has a checkbox in front of its name. Unticking it turns the action off for every agent, poll and workflow: "Disabling stops an action for agents, polls and workflows." A disabled action shows "Disabled workspace-wide". Re-enabling keeps each agent's own permissions, but an Allow remembered for this run only asks again, and under strict permissions so does every action set to run without asking. CLI sessions need a new session. Any member can change this switch.

## Permission modes of CLI agents

A CLI harness in **Bypass permissions** mode still follows these settings for Dispand tools: an action set to run does so, and an action that asks still asks. An agent's own approval request asks in every mode. See [Harnesses](../agents/harnesses.md).

:::caution[Keep outside actions on Ask]
An action that reaches outside Dispand can carry what the agent has read. For an agent that reads confidential data, keep those actions on **Ask before use**.
:::
