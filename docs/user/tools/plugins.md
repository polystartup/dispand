---
title: Plugins
description: Install plugins from marketplaces, set up what they define, change what they brought, update them and decide conflicts, and uninstall them.
sidebar:
  order: 5
---

A plugin brings skills, tools and agents that other people made. You find plugins in marketplaces, install the parts you want, and Dispand keeps track of what came from the plugin so it can update or remove it cleanly.

Open the account menu, then **Plugins**. Plugins are on its **Discover** and **Installed** tabs (the same page has the **Tools** and **Skills** tabs). Browsing is open to every member. Adding, syncing and removing sources, installing, setting up, updating and uninstalling are for managers and the organization owner.

:::note
Dispand imports skills, MCP servers, agents and the plugin's definitions (tables, agents, triggers) into the workspace. It never brings hooks, commands or the plugin's programs in `bin/` into the workspace, because they would run code you haven't approved. The install sheet lists them under **Not imported**. A plugin in the Agent Plugins layout (a root `plugin.json`) has no place for them, so the workspace import doesn't read or list them. A native installation reads a plugin's hooks and lists them on the install sheet, except `PreToolUse` and `PermissionRequest` hooks, which never run. The others run only in a container runner, once a manager grants the plugin to an agent.
:::

To write a plugin of your own, see [Write a plugin](write-a-plugin.md).

## Add a marketplace

The **Marketplaces** section of **Discover** says where plugins and skills come from: Git repositories (with a `.claude-plugin/marketplace.json`, a `skills/` folder, one plugin or one skill), by `https://` URL or GitHub `owner/repo`, and sites that publish `/.well-known/skills/`.

Two marketplaces are built in and can't be removed: `claude-plugins-official` and `anthropic-agent-skills`.

To add a source:

1. Under **Marketplaces**, pick the kind of source in the list: **Git repository** or **Skill site**.
2. Enter `owner/repo` or `https://…/marketplace.git`, or the site's address.
3. Click **Add marketplace** (or **Add skill site**). A duplicate reads "This marketplace is already added."

Each source row shows how many plugins it has and when it was synced ("`<n>` plugins · synced `<when>`", or "Not synced yet"). Click **Sync** to read it again. A failed sync shows "Last sync failed: `<error>`". Click **Remove** to delete a source; it is refused while plugins from it are installed ("Remove its plugins first: `<plugins>`.").

A link of the form `/settings/plugins?add=<source>&kind=git` (or `kind=well-known`) fills the form for you. It shows "A link filled in this source. Check its address, then add it." and nothing is fetched until you click **Add marketplace** or **Add skill site**. A member sees "Only a manager of this workspace can add a source. Open the link in a workspace you manage, or ask a manager."

Fetch rules: Git sources must be `https` with no credentials in the URL, and are cut at 60 seconds or 200 MiB. A skill site may redirect only within its own origin. A repository with nothing Dispand reads is refused ("This repository has none of a .claude-plugin/marketplace.json, a skills/ folder, a .claude-plugin/plugin.json or a SKILL.md.").

:::hosted
app.dispand.com can't reach addresses on private networks, so a marketplace must be reachable from the public internet.
:::

## Install a plugin

1. In **Plugins**, open the **Discover** tab. Use **Search plugins** to narrow the list ("Showing `<n>` of `<total>`. Search to narrow them down."). With no marketplace synced, it reads "No plugin yet: sync a marketplace below to see its plugins."
2. Click **Install** on a plugin. An entry that can't be installed shows "Unsupported source: `<reason>`". Only Git repositories and skill sites are supported.
3. In the sheet "Install `<name>`", pick what to bring in:
   - **Skills**: the skills to import.
   - **MCP servers**: each becomes a tool that calls the URL shown. Its settings go there, stored encrypted and never shown again. A server marked "Runs a command on a machine: not yet supported" can't be ticked here: add it as a runner tool from [Set up](#set-up-a-plugins-definitions) instead.
   - **Agents**: pick a **Harness** for them ("The agents run there, with the plugin's skills and tools you import."). Without a harness: "Add a harness first to import agents."
   - Definitions the plugin can set up (tables, agents, triggers). What you tick is made with the install; the rest can be set up later. Each agent template is a row with the agent's **Name** (it starts as the template's name, which Dispand shows after the plugin's) and its harness. **Add another from this template** adds a second agent of the same template, with its own name. The templates stay available in **New agent** afterwards.
   - **Whole plugin**: when the source provides one, the install sheet keeps the whole plugin for agents automatically. Grant it to an agent on its page: with a CLI harness on a container runner, its sessions then load the whole plugin (hooks, commands and servers included); otherwise they use the workspace copies. Dispand doesn't install community plugins or skills natively. Its **Runs natively** section lists each hook with what it runs or sends (a command and its arguments, an address, a prompt, a tool call), each server and language server with how it starts, each monitor with its command, each **Command on the agent's path** (a file of the plugin's `bin/` folder, which the agent can run by its name), and the scripts they start. Keys and passwords in an address, and header values, are hidden; environment values are shown as the plugin sets them. A plugin's other parts (its settings, themes, output styles, workflows) are left out of what the CLI loads. A runner older than this rule gets no native plugin: update it to load them.
4. Click **Install**. The result reads "Installed in the workspace." Anything not made yet shows "Not made yet: open Set up on the plugin to go on."

Install makes one skill package named after the plugin with the skills you ticked, HTTP tools for the servers you ticked (with the settings you entered, stored encrypted), and agents on the harness you picked. The tools it gives agents **all ask before use** until you change that. See [Tool permissions](../inbox/permissions.md).

Install is refused when:

- nothing is picked ("Pick at least one skill, MCP server or agent.");
- agents are picked without a harness ("Pick the harness the plugin's agents run on.");
- the plugin changed since you looked ("`<plugin>` changed since you reviewed it: look at it again before installing.");
- it is already installed, or a skill with that name exists ("`<plugin>` is already installed.", "A skill is already called “`<name>`”.").

An agent, such as Stem, can propose an install too. Its proposal picks skills and definitions only; MCP servers, agent files and native installation are yours to add. You approve it in the [Inbox](../inbox/inbox.md).

## Set up a plugin's definitions

Click **Set up** on a row of the **Installed** tab. The sheet "Set up `<name>`" lets you pick the tables, agents and triggers to make from the plugin. They are the plugin's and listed under its name: what you change of them is yours and kept, and a table's rows are always yours.

1. Pick what to make. Agents need a harness ("Pick a harness").
2. Read **What will be made**.
3. Click **Set up**. Each item ends as `made`, `refused` or `not made`.

If setting up stops, what was made stays: fix what stopped it, then set up again and it goes on from there. Some items wait for something:

- "Its URL needs a setting: add it from the plugin's page."
- "`<name>` runs on your machine: add it in Settings → Tools." Settings → Tools means the account menu, then **Plugins**, then the **Tools** tab: add that catalog entry as a [runner tool](tools.md#run-a-tool-on-a-runner).
- "The plugin's file `<file>`, which may define the table “`<table>`”, wasn't read, so nothing is made on a table of yours with that name. Update the plugin once its file is fixed." A trigger, agent or field that names that table waits.
- "Its poll runs “`<action>`” unasked, which the install doesn't grant: let `<agent>` run it, then set the trigger up."

When Set up adds a tool that a template asks for, it offers to give that tool to the agents already made from the template, each named and ticked. Untick an agent to leave it without the tool. Nothing joins an agent without this: a tool set up later never reaches an agent by itself.

A plugin's server that runs a command (a stdio server) becomes a runner tool: pick its runner in Set up. This needs the plugin's files, which Dispand keeps only for a plugin that follows the Agent Plugins standard and is small enough for a runner; otherwise setup waits with "Dispand keeps no files of this plugin to run it on a runner: add it from a runner's own MCP servers (Settings → Tools → Add runner tool), or update the plugin if it follows the Agent Plugins standard." The runner runs it only once that machine allows it. The tool's page shows **To allow it, run on the runner's machine** with a command like `dispand-runner allow-plugin <tool id> <name>@<digest>`. Run it there, answer `yes` when it shows the launch entry, and restart the runner. Any update that changes the plugin's files or command needs a new `allow-plugin`. See [Runner configuration](../runners/config.md).

To run the same server on another runner, open the tool's page, pick the runner under **Add it on another runner**, then **Add**. It becomes another tool, named for that runner (such as `notes (Laptop)`), with its own permissions: on another machine the same server may use other keys, so what you let the first one run without asking doesn't carry over. Give each agent the tool on its harness's runner, and allow the plugin on that machine too. An agent on **Match tags** can take a copy per runner, and runs on each runner with that runner's copy ([Match tags](../agents/agents.md#model)). The plugin's own agents and triggers get its first copy when set up or updated; give them another runner's copy on the agent's page. A runner gets one such tool per server: adding it there again says "This plugin's server is already a tool on that runner."

## Change what a plugin brought

A plugin's agents, tools and triggers are shown as `<plugin>/<name>`. On their pages you read "It is `<plugin>`'s. An update of the plugin replaces what you haven't changed, and it goes when the plugin is uninstalled."

- An agent follows the plugin's agent it was made from: the plugin alone writes its instructions and the skills it brings. Write yours in its **Additional instructions**, or unlink it from the plugin to make it yours. See [Agents a plugin brought](../agents/agents.md#agents-a-plugin-brought).
- A tool's or a trigger's field you change is marked "`<field>`: yours, kept through updates". Click **Reset to the plugin's** to take the plugin's value back. Only that field changes: what else you typed on the page stays, not saved yet.
- An update never sets your local settings: an agent's harness and model, a tool's headers and sign-in, and which actions are enabled. A new tool address from the plugin still clears the tool's sign-in, as shown in [Update a plugin](#update-a-plugin).
- A plugin's skill is edited file by file, with its **Files** button (the account menu, then **Plugins**, then the **Skills** tab). See [Skills](skills.md#built-in-and-plugin-skills).
- A plugin's tool can't be deleted on its own. Uninstall the plugin. An agent made from a plugin's agent can be: it is deleted like any other agent (see [Delete an agent](../agents/agents.md#delete-an-agent)).

## Export a setup

A manager can export the workspace's setup as one file that another workspace can use: the next client, a second business, or a trial workspace moved to the real one. On the **Installed** tab, click **Export setup**, beside the page's title. The dialog says "Take this workspace's setup out as a file, to set it up again in another workspace."

The dialog has these parts:

- **Business name**: "It names the file." It starts as the name of the "Generated: …" plugin, or the workspace's name when there is none. It is at most 100 characters.
- **What goes**: your **Tables**, **Tools**, **Agents**, **Triggers** and **Workflows**, each with a checkbox. Under the title is the sentence "Everything that starts by itself arrives off: turn each on once you've tried it." That covers triggers and workflow schedules. If you untick an item that another item needs, the dialog shows the problem under the item that needs it, and **Download** stays off until you fix it. A tool that nothing ticked uses stays in the workspace: "Stays here: nothing that goes uses it."
- **Text that goes out**: every text the file holds, in full, under the item it belongs to: descriptions, instructions, prompts, schedules and the like, and every value of a poll's arguments, numbers and yes-or-no values included. Ids the app made are folded under **Internal ids**. A value that looks like a key is highlighted with "Looks like a key: anyone with this file can read it." A text that names a row of this workspace is highlighted with "Names a row of this workspace, which another workspace doesn't have." Change the text in the workspace and export again, or export anyway.
- **Stays behind**: what the file leaves out, one line per kind with its names, and for many kinds a line on what to do in the other workspace.

A file holds at most 60 items and 64 KiB. Past that the dialog shows "Too large for one file: untick some items. Items that use each other must go in the same file." and **Download** stays off.

Click **Download** to get `<business>.dispand-setup.json`. Before it saves, Dispand reads the setup again. If anything you were shown has changed, nothing is saved: the dialog says "The setup changed since you read it. Check it below, then download it again." So the file holds only what the dialog showed. Then the dialog closes with "Setup exported. Paste it to Stem in the other workspace, or give it to your assistant."

The file is a setup draft, the format described in [Draft a setup with your AI assistant](../get-started/draft-with-your-assistant.md). Paste it to Stem in the other workspace, or give it to your assistant, read the one proposal and approve it. The file's notes show on the approval card under **Notes from the setup**.

### What stays behind

Each kind appears under **Stays behind** only when something of it is left. The names come after the kind, as "Sign-ins and keys: Mail". The dialog adds a line on what to do for these kinds:

- **Tools' own names**: they arrive under the catalog's names. Rename them there.
- **Tool actions that would be freer there**: see [Permissions](#permissions).
- **Full addresses of tools added by URL**: the file holds only the start of each address, such as `https://tools.example.com`, since the rest may hold a key. In the other workspace, enter each one's full address on its page under **Tools**. The file carries a line for each, for whoever loads it.
- **Tools added by URL**: tools you added with an address that you didn't tick, or that nothing ticked uses. Add them again in the other workspace, with their own address and key, then give them to their agents and set their actions.
- **Skills**: write them again there, or bring them in a plugin.
- **To make again**: triggers and workflows whose tool or table wouldn't take them there. Make them again once the tools and tables they use are set up. For a table and its parent, choose the parent again.
- **Workflows and polls that need a chosen row**: they stay behind. Make them again there, with a row of that workspace.
- **Triggers with a condition on a chosen row**: they go without that condition and arrive off. Choose the row again there, then turn them on.
- **Triggers with a new name**: triggers of two agents had the same name. Rename them there if you like.
- **Changes to a table's first field**: rename or change the first field again there.
- **Tables only managers open**: they arrive open to everyone. Turn on **Managers only** again there, on each table's page, before you add rows.
- **Consults**: add them again there, on the agent's page.
- **Installed plugins**: install them again there if you want their updates. What they made here goes as your own.
- **Agents that ask chosen people**: choose the people again, on the agent's page.
- **Agents' own model, effort or tags**: choose them again, on the agent's page.
- **Schedules on the workspace's model key**: choose the workspace's model key again there.
- **Workspace settings**: set them again there. Strict permissions are under Harnesses, **Jobs before a checkpoint** and **Time zone of budgets** under Spending, **Stem reads release notes** on the Installed plugins page.

These kinds stay behind with no line, because they are never part of a file:

- **Sign-ins and keys**: you sign in to each tool again in the other workspace.
- **Other tools**: runner tools, tools that can't be carried, and catalog tools that nothing ticked uses.
- **Pages**.
- **Webhooks**.
- **Triggers on other agents' Jobs**.
- **Stem, its triggers and the workflows that use it**: each workspace has its own Stem.
- **Budgets and limits**.
- **Memory**.
- **Rows and files**.
- **People and their roles**.
- **Teams**.
- **Harnesses and runners**.

### Permissions

A tool action that was Off or Ask here, or had a **Never when** limit, can be freer in the other workspace, because a tool added there starts with its own defaults and no limits. For each one the dialog adds a line under **Tool actions that would be freer there**, in one of these forms:

- "`<action>` of `<tool>` was Off for `<agent>`: set it again"
- "`<action>` of `<tool>` was Ask for `<agent>`: set it again"
- "`<action>` of `<tool>` had limits that refuse calls for `<agent>`: set them again" (its **Never when** rules)
- "`<action>` of `<tool>` was Off for the whole workspace: set it again"
- "`<action>` of `<tool>` was Off for polls: set it again"

The file carries the same lines in its notes, so the person who loads it sees them on the approval card under **Notes from the setup**. The file also carries a note for each trigger that lost a condition on a row and arrives off, and for each workflow that stayed behind because it needs a chosen row. At most 100 notes of 300 characters each fit in a file.

The export changes nothing in the workspace. The [Audit log](../workspace/audit.md) records that a setup was exported, with counts only. The file is not a backup, and Dispand has no way to publish it or send it to another workspace: you pass the file on yourself. For several clients, see [The same setup for several clients](../get-started/same-setup-for-several-clients.md).

## Update a plugin

Click **Update** on a row of the **Installed** tab. The screen "Update `<name>`" says "What this update changes. What you changed yourself stays yours unless you take the plugin's value. Nothing is applied until you confirm." Read it, then click **Update**.

The screen has these parts, shown when they apply:

- **You changed these, and so did the plugin**: conflicts, for tools, triggers, tables and skills. An agent has none: the plugin's instructions and skills are the plugin's alone. For each, you see **The plugin's, before**, **Yours** and **The plugin's, now**, and choose **Take the plugin's**, **Let Stem deal with it** or **Keep mine**. A skill the new version drops, where you added or changed files, is one question: **Keep mine** keeps the whole skill as yours, and **Take the plugin's** removes it with your files. Stem can't decide that one.
- **Changes that give more**: an agent may do more (its rights, tables, skills, tools, consults or escalations), a tool gets another URL or transport, or a trigger fires otherwise or runs more Jobs. A tool's new address "Clears its sign-in, and its saved headers when the origin or the transport changes: enter them again on the tool's page."
- Wording changes ("`<n>` wording changes"): before and after text. A skill file change names who it reaches. One in a skill you removed is listed too, since **Reset** would bring in its new text; the skill stays removed.
- Other changes that follow the plugin silently.
- **Changes to the plugin's tables**: ticked boxes ("Add the field…", "Remove the field…", "Change the type of…"). Ticking one that removes values shows how many rows it affects ("Ticked, it removes the values of `<n>` rows."). A field that becomes a single select takes the plugin's choices: a value that matches one keeps it, and any other value stays as a choice of its own. A change you leave unticked stays on the plugin's row with an **Apply** button.
- **New in this version**: the update creates none of these. **Set up** opens afterwards so you can pick them. A new template is offered there and in **New agent**: no agent is made from it. A table of yours with the same name is never used in its place.
- **No longer in this version**: what the plugin dropped. If it is in use, you choose **Keep as yours** or **Delete**, as for an uninstall.
- **Runs natively**, when what the plugin runs natively changed: everything the new version runs, marked new, changed or removed against the version its agents run now. Selecting **Update** approves it: agents granted the plugin run the new version from their next session.
- **Release notes for `<version>`**, read from the plugin's `CHANGELOG.md`, or "No release notes: from `<from>` to `<to>`."

The result reads "Updated to `<sha>`.", "Updated to `<sha>`, except `<failed>`." or "Already up to date." A plugin generated in this workspace can't be updated ("there is nothing to update it from").

Tools a plugin update gives an agent you already have ask before every action until you say otherwise.

Each template change says which agents it reaches ("Template “Intake and research”: reaches Intake FR and Intake US, and the agents made from it next"). An update reaches every agent made from a template the same way. What the template adds is given to each of them; what it drops is taken away; what an owner gave or took away of their own stays so. A change to a template shows even when no agent is made from it yet, since the next agent made from it takes it whole. If an agent can't take its change (for example, its additional instructions leave no room for the plugin's longer instructions), the update says so, and its template stays at the version before for it: the next look at **Update** offers the change again, once the reason is fixed. A template the new version drops is asked about under **No longer in this version**: **Keep as yours** unlinks its agents, **Delete** deletes them.

### Update by itself

A manager can turn on **Update by itself** on a plugin's row in the **Installed** tab. It is off on every install. Turning it on takes effect at once; the sentence under the switch says what you accept, and turning it off is as easy. Once on, the row says who turned it on ("Turned on by `<name>`."). Members only read "Updates by itself". A skill site has no versions to follow, so its switch stays off ("A skill site has no versions to follow: update it by hand.").

Dispand looks for a newer version of each plugin about once a day. The row shows it when there is one ("A newer version is on offer: `<sha>`."). A plugin set to update by itself moves to it only when nothing in it needs a decision. Changes that give agents more, change what its agents are told, or touch text you edited wait for a manager, who updates by hand with **Update**. A template's change waits the same way, even when no agent is made from it yet.

Where your install doesn't scan plugins, nobody checks the versions it follows, and the switch says so. Skill text moves without anyone reading it. It also moves only to a version built on the installed one. Changes to the code the plugin runs on your runners never move by themselves: the row then says its code "stays at the revision a manager approved until one approves the new one". Conversations keep running the approved code until a manager clicks **Approve this revision for native execution**, reads what the new code runs, and approves it.

Where your install scans plugins, it follows the latest scanned version instead. It moves only when that version's scan finds nothing new to warn about, and then the code it runs on your runners moves too. The switch can be turned on only once the installed version has a finished scan with no malware.

While the installed version can't be followed (its scan isn't finished, or found malware), the switch says why; a manager can still turn it off. If the manager who turned it on no longer manages the workspace, it turns itself off and the workspace's managers get a Notice. Each move and each change of the switch is in [Audit](../workspace/audit.md).

After an update of Dispand, a plugin whose code runs on your runners may wait for a manager to approve its native revision again, and your runners need updating too to keep loading native plugins.

### Let Stem deal with it

Pick **Let Stem deal with it** on a conflict and Stem decides after the update, with no tool but its decision. Until it does, the value stays yours. Stem must be set up first ("Set Stem up first.").

- When Stem picks your value or the plugin's, the change applies at once. For an agent's rights, only keeping your value applies at once.
- A merged text, a rights change, a table change that removes values, a trigger change that drops what waits on a [hold](../automate/triggers.md#put-a-trigger-on-hold) a person set, or a new address for a tool that a **Poll** on such a hold reads waits in one Approval in your [Inbox](../inbox/inbox.md) for that update. It reads "Stem merged these values for the update of `<plugin>`. Answer each one: until you accept it, yours stays." Answer each item with **Accept Stem's** or **Keep mine**. Answering the whole Approval at once is refused ("Answer this Approval item by item, in the Inbox.").
- On the element's page you see the state: "Plugin changed this: Stem is looking", "Stem suggests a value", or "Plugin changed this" with **Keep mine**, **Take the plugin's**, **Let Stem deal with it**.

### Stem reads release notes

At the top of the **Installed** tab, a manager can tick **Stem reads release notes**. It is off by default and takes effect at once. Under it: "Turned on by `<name>`." Members see "Stem reads release notes." when it is on.

- Once a day Dispand looks for a newer version of each plugin. When the box is on, it works out what in the workspace uses what the version changes: agents, workflows, triggers, tables, skills and pages. If nothing is used, nothing else happens.
- If something is used, Stem reads the version once: what changed in its files, what uses it, and its `CHANGELOG.md`. A version is read once per workspace, whatever happens.
- Stem needs a cloud harness. On Claude Code or Codex the box can't be ticked: "Needs a cloud harness: Stem runs on `<harness>`. Change it in Stem settings." The reading counts against Stem's budget.
- While Stem reads, the plugin's row says "Stem is reading `<version>`…". If it finds changes, the row says "`<version>` is available. Stem found changes for `<n>` people." The update screen then starts with **What Stem found**: each thing that uses what changed, with its owner, and who will be asked to approve a change. Only managers see these lines, and a widget page only when it is their own.
- Stem only writes fixes of text: an agent's or a trigger's instructions, or a workflow step's prompt. For an agent made from a template, a fix goes in its additional instructions: the plugin's own instructions are the plugin's. It never changes a right, a page or a widget. It can't fix a text longer than 4,000 characters: it names it, and the owner edits it.
- Nobody is asked anything before the version is installed. When a manager installs it, each owner gets one Approval in their Inbox. It says "Written by Stem after reading the plugin author's notes for `<plugin>` `<version>`.", then "`<plugin>` was updated to `<version>` on `<date>`. Until you approve, `<items>` may not work as before." Each change shows the item and what it edits (its instructions, or a workflow step by its name), the text before and after, and is marked **Changed in its files** or **Only in its notes**. **Full definition**, folded below, shows exactly what approving writes. If an item was edited since Stem wrote the fix, the card names what changed and the full definition opens: that item's change isn't made and the item stays as it is, while the other changes apply. If the owner left, the Approval goes to the manager who ticked the box.
- Approving makes each edit as you, with your rights, only if the text is still the one Stem read. A text edited since stays as it is.
- A fix for a version that isn't the one installed (a version skipped), or for a text edited since Stem read it, is dropped without asking anyone.
- With **Update by itself** on, a version waits while Stem reads it, and waits for a manager when Stem found changes.

If the manager who ticked the box stops managing the workspace, the box turns off and the managers get a Notice: "Stem no longer reads release notes".

Managers see a **History** line on each plugin's row. Open it to see, newest first: each update ("Updated to `<version>` by `<name>`", or "by itself"), and for each version Stem read what it found ("Stem: nothing in this workspace uses what changed in `<version>`.", "Stem read `<version>`: nothing to change.", "Stem read `<version>`: changes for `<names>`.", or "Stem couldn't read `<version>`: `<reason>`."), "No release notes." when the version had none, who approved or declined their change, and any approved change that wasn't made because its item changed since Stem read it. Members don't see it: like Audit, it is for managers.

## Uninstall a plugin

1. On the **Installed** tab, click **Remove** on the plugin.
2. The sheet "Remove `<name>`" says what the plugin brought goes with it, and you are asked only about what is **In use**: something you changed, a table with rows, an agent with a Job running or waiting, or anything of yours that uses it, such as a [page](../data/pages.md) that shows a table or starts an agent, including one built by an agent. Every agent made from the plugin is asked about. For each element choose **Keep as yours** (it stays, as yours; a kept agent is unlinked, its additional instructions joined to the plugin's) or **Delete**. Everything starts on **Keep as yours**.
3. Read the consequences for each kind, for example for a tool: "Deleting it removes its saved headers and sign-in, and takes it off the agents and skills that use it."
4. Click **Remove plugin**.

Nothing is removed until you confirm, and Job history is always kept. A tool, agent or table that a workflow uses can only be kept, and so can a table that a trigger watches while it is on, yours or another plugin's: change what the trigger watches or turn it off to delete the table. Related items must be decided together ("`<name>` names the rows of `<other>`: keep both, or delete both."). If nothing is in use, the sheet reads "Nothing of it is in use: its `<n>` elements go with it." If something changed meanwhile you see "`<plugin>` changed since you looked: look at what would be removed again."

If you installed natively, the sheet also has a **Native installations** section that removes the native copy first. A plugin that was generated in this workspace lists what approved proposals created; removing it keeps them.

An agent is deleted only through a Stem proposal or by removing a plugin that brought it. Removing a plugin and choosing **Delete** for its agent stops the agent's active Jobs and keeps their history.

## Plugin scans

Some Dispand installs scan a plugin before it is installed or updated. Where yours does, the install, update and approve-native sheets open with the scan of exactly the version you are about to install:

- **What it says it does**: the plugin's own description, then what the scan read of it (what runs on your runners, the addresses it contacts, what it reads).
- **What we found**: each finding as a **Warning** or a **Note**, with its kind ("Sends data to an address its description doesn't mention"…), the file and line, and the line itself.
- **Possible malware, not confirmed**: a warning, listed first, when the scan saw signs of malware that a second check couldn't confirm. Look closely before going on: the version isn't blocked, so the decision is yours.
- "We looked for `<n>` risks and didn't find them": open it to see which. This isn't proof that the plugin is safe: you decide.
- **Not checked**: files that aren't text, files too large to scan, and remote servers, whose code isn't in the plugin.

While the scan runs, the sheet says "Being scanned" and **Install** stays off until it finishes. You can keep the sheet open or come back later. A manager can also choose **Install without a scan…**, read the warning, then confirm with **Install without a scan**. The scan keeps running after you install. If the scan didn't finish, or can't run right now, a manager can press **Scan again**, on any of the three sheets.

While the newest version's scan isn't finished, the sheet may offer **Install the scanned version** (**Update to the scanned version** on the update sheet): an earlier version of the same marketplace entry whose scan is finished and found no malware, with its commit, scan date and summary. Pressing it reads that version: the sheet's title names its commit, and installing or updating takes exactly that version. If it reads differently under the marketplace's listing today, the sheet says its scan doesn't apply and shows it as not scanned. An update only offers a version newer than the installed one, and no earlier version is offered when the newest was found to be malware. When **Scan again** on an update reads a newer version, the choices you made on the sheet are cleared: make them again.

A version found to be malware reads "This version is blocked" and can't be installed in any workspace. If you think the scan is wrong, write to the address the sheet gives, with the code it shows. In Discover, such a plugin reads "Blocked: malware" where **Install** was; its name still opens the sheet, so you can read why.

An update applies at once only when its scan is finished with no warning. Approving a native revision always waits for a finished scan. An agent's proposal never installs a plugin without a scan: its card shows the scan, and **Approve** turns on when the scan finishes. To install it before then, choose **Install it myself…**: the install sheet opens with the proposal's skills and setup ticked, and the warning is there. A proposal to install a blocked version leaves only **Deny**. If scans are turned off after a proposal is made, its **Approve** no longer waits. Members see the scan, but only managers and the organization owner can install.

### On the installed row

Where your install scans plugins, each row of the **Installed** tab says what the scan of the installed version found ("Scanned `<date>` · `<summary>`", with **See the report**). A row may also say "Not scanned: it was installed before its scan finished.", "Not scanned: its scan didn't finish.", "Not scanned: past the scan limit for now." or "Not scanned yet: installed before plugins were scanned." When a version's source moved, the row adds that it can't be scanned again.

When a scan finds malware in the version you installed, the row starts with "Malware found in the installed version", what was found, and what still works. The plugin stays installed, and agents given it keep its skills. Its native code no longer loads in new sessions, though sessions already running keep it until they end. A manager can remove it, or, when a newer version's scan found no malware, click **Update to `<sha>`** to open the update sheet on that version. Members read "Managers have been told." Update by itself stops for that plugin.

The native code can also be held back while the installed version itself is clean: the native revision your runners load is the one found to be malware. The row then says "Its native code doesn't load in new sessions…", that its skills, agents and tools still work, and what to do: approve the native code of the version installed now, or remove the plugin.

### Notices to managers

A plugin's managers get a Notice in their [Inbox](../inbox/inbox.md), with **Open the plugin**, when:

- a scan that finished after the plugin was installed found warnings, in a version installed before its scan finished: read what it found and decide whether to keep it;
- a scan found malware in the installed version: remove or update it;
- Update by itself turned off because the manager who turned it on no longer manages the workspace: turn it back on if you want it.

There is one Notice at a time per plugin and kind. Members get none.

## Safety

Plugins and marketplaces are text from other people. A Job that adds a marketplace, reads a marketplace's list, a plugin preview or a skill search becomes steered: from then on it asks before every change and every tool action ([Steered Jobs](../inbox/permissions.md#steered-jobs)). Agents make these reads only from a conversation on a cloud harness. See [Security model](../reference/security.md).

A plugin's files must not carry secrets (an API key in a server's environment, a password in a script): everyone in the workspace can read them in the plugin's preview.
