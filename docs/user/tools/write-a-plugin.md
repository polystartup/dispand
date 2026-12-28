---
title: Write a plugin
description: Package tables, agents, triggers, skills and MCP servers as a Dispand plugin. The files, every field, what is never imported and the limits.
sidebar:
  order: 6
---

:::note
The `com.dispand` part of the format (tables, agents and triggers) may still change while Dispand is in its first versions. [Check your plugin](#check-it) against the Dispand version it will run on.
:::

A plugin is a folder of JSON and Markdown files in a Git repository. You write them by hand, and anyone who adds your repository can install them in a workspace. This page lists every file Dispand reads and every field in it. To install a plugin, see [Plugins](plugins.md).

Dispand reads a plugin without running anything. A file that doesn't read is listed as **Not imported** and the rest of the plugin loads, except where a section below says the plugin is refused.

Out of scope here:

- Pages and workflows: a plugin has no place for them.
- Code that runs at import: "Workspace plugin imports bring files, never code that runs."

## Start from the example

The folder [`examples/law-firm`](https://github.com/polystartup/dispand/tree/main/examples/law-firm) is a small law firm's intake: tables for clients, matters and research, three agents, three triggers, a skill and an MCP server. Every snippet on this page is a file of it.

Start your plugin as a copy of it, under a name of your own. This needs Node.js 26 or later:

```sh
npx dispand plugin new acme-intake
```

It makes the folder `acme-intake` in the current folder, with that name in its `plugin.json`, and prints:

```text
Made acme-intake/ from the law-firm example.
Next: edit it, then run npx dispand plugin check ./acme-intake
Guide: https://github.com/polystartup/dispand/blob/main/docs/user/tools/write-a-plugin.md
```

The name follows the rule of the manifest's [`name`](#pluginjson). If a file or folder already has that name, the command stops and changes nothing.

You can also copy `examples/law-firm` by hand and change `name` in its `plugin.json`.

## The layout

```text
law-firm/
  plugin.json
  mcp.json
  skills/
    legal-research/
      SKILL.md
  com.dispand/
    primitives/
      clients.json
      matters.json
      research.json
    agents/
      drafting.md
      intake-and-research.md
      matter-upkeep.md
    triggers/
      matter-changed.json
      new-client-email.json
      research-recorded.json
```

The folder with `plugin.json` is the plugin's root. Dispand reads these places and no others:

| Place | Holds |
| --- | --- |
| `plugin.json` | The manifest. Required. |
| `skills/<name>/SKILL.md` | One skill per folder. |
| `mcp.json` | MCP servers. |
| `com.dispand/primitives/*.json` | Tables. |
| `com.dispand/agents/*.md` | Agents. |
| `com.dispand/triggers/*.json` | Triggers. |

Files are read in name order. A definition's name is unique within its kind, and case is ignored: the second one with a name is not imported.

## plugin.json

From `examples/law-firm/plugin.json`:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "law-firm",
  "version": "1.0.0",
  "description": "A small law firm's workspace: clients, their matters and the research on them.",
  "license": "Apache-2.0",
  "extensions": {
    "com.dispand": {
      "description": "Tables for clients, matters and research, agents that take in client mail, research and draft, and the triggers that start them."
    }
  }
}
```

| Field | Type | What it does |
| --- | --- | --- |
| `$schema` | text | Required. It must be exactly `https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`. Dispand doesn't fetch it. |
| `name` | text | Required. 1 to 64 characters from `a-z`, `0-9`, `-` and `.`, starting and ending with a letter or a digit, with no `--` or `..`. |
| `version` | text | The plugin's version. Dispand keeps the first 100 characters. |
| `description` | text | What the plugin is. |
| `author` | object | `name`, `email` and `url`, all text. No other key. |
| `homepage`, `repository`, `license` | text | Kept as written. |
| `keywords` | list of text | Kept as written. |
| `extensions` | object | Only `extensions["com.dispand"]` is read, and only its `description` (text, at most 1,000 characters). Another key of it, and every other extension, is ignored. An `extensions` that isn't an object is ignored and listed. |

The plugin is refused when `plugin.json` is a link, is larger than 1 MiB, isn't a JSON object, has no `$schema` (unless a `.claude-plugin/plugin.json` with a `name` is there too: the folder is then read as a Claude plugin), targets another version, has no `name` or one that breaks the rule above (`Law Firm` is refused), has another field of the wrong type, or has an `author` with a key other than `name`, `email` and `url`. Without a `plugin.json`, Dispand reads the folder as a Claude plugin and silently ignores `com.dispand/`. A field that isn't in the table is ignored and listed as **Not imported**.

## Skills

A skill is a folder `skills/<name>/` with a `SKILL.md` in it. From `examples/law-firm/skills/legal-research/SKILL.md`:

```md
---
name: legal-research
description: Researches a matter in published decisions and records what it found.
---

# Legal research

Search published decisions for the matter's question, keep the ones that apply, and record each
with its reference and why it matters.
```

| Part | Rule |
| --- | --- |
| Folder name | Lowercase words joined by single hyphens (`a-z`, `0-9` and `-`, so not `a--b` or `ab-`), 1 to 64 characters. |
| `name` | Required. The same as the folder name. |
| `description` | Required, not empty, at most 1,024 characters. |
| Body | What the agent should do. Any other file in the folder (scripts, references, templates) comes with the skill. A folder inside the skill that holds its own `SKILL.md` must follow the folder name rule too, or CLI sessions with the plugin's skills don't start. |

A folder of `skills/` without a `SKILL.md` is not read and not listed. A skill is not imported when its name is wrong or taken by another skill of the plugin, its `SKILL.md` isn't UTF-8 text with front matter, or it has too many or too large files. A name with a double or final hyphen is imported, but CLI sessions with the plugin's skills then don't start. A link, a file that isn't a regular file, a file over 2 MiB, and any path with a `.claude` or `.mcp.json` part, over 255 characters or more than 10 levels deep, counted from the skill's folder name to the file name, both included, are left out of the skill and listed.

## mcp.json

An MCP server the plugin's agents can use. From `examples/law-firm/mcp.json`:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "case-law": { "type": "streamable-http", "url": "https://case-law.example.com/mcp" }
  }
}
```

| Field | Type | What it does |
| --- | --- | --- |
| `$schema` | text | Required. `https://agent-plugins.org/schemas/1.0.0/mcp.schema.json`. |
| `mcpServers` | object | Required. One entry per server, named by its key (1 to 100 characters). No other top-level key. |

Each server has a `type`, which is required, and the fields of that type. A field the type doesn't take makes the server not imported.

`streamable-http` and `sse`:

| Field | Type | What it does |
| --- | --- | --- |
| `url` | text | Required. An absolute `https` address with no user name, password or `#`. `http` is allowed only for a loopback address. It can't hold `${`. |
| `headers` | object of text | Sent with each request. At most 20. Valid HTTP header names, none twice (case ignored); each value one line of at most 4,000 characters, with no `${`. |

`stdio`:

| Field | Type | What it does |
| --- | --- | --- |
| `command` | text | Required. One name, or one `./` path inside the plugin, with no spaces. |
| `args` | list of text | The arguments. |
| `env` | object of text | The environment. It can't set `PLUGIN_ROOT` or `PLUGIN_DATA`. |
| `cwd` | text | The working directory: a `./` path, or a path under `${PLUGIN_ROOT}` or `${PLUGIN_DATA}`, that stays inside that folder. |

A `stdio` server can take a file of the Job. When the agent puts `file:` and an attachment id (`file:att_…`) where a tool takes a file's path, the server gets the path of a read-only copy instead, in a folder of that call's own that is removed once the call is answered. The agent is told so in each tool's description. Only files the Job may read, up to 20 a call and 10 MiB each; the copy keeps the file's name, made safe. So, to take a file, take a path in a string argument and open it.

A `stdio` server can also return a file it writes, of up to 10 MiB, and up to 64 MiB for all the files one result links: past either, none of the result's files is kept and the result says why. On a runner that runs plugins in a worker of their own (the container runner), write it directly in the folder `PLUGIN_OUT` names, and return a `resource_link` whose `uri` is its `file://` address: the file becomes the Job's, like an image or an embedded resource in a result, and is removed from the folder. A file in a sub-folder, a link, or a file anywhere else is left as it is. On other runners, return the file's bytes as an embedded resource instead.

Put no secret in `headers` or anywhere else in the repository: whoever can read it can read the secret. A person adds headers and sign-in on the tool after installing. A `stdio` server becomes a runner tool, not a workspace tool, as [Plugins](plugins.md#set-up-a-plugins-definitions) explains.

All of `mcp.json` is not imported when it isn't a regular file of at most 1 MiB, isn't a JSON object, has a missing, unknown or different `$schema` version than `plugin.json`, or has a key other than `$schema` and `mcpServers`. A server alone is not imported when it breaks a rule above or its key is empty or longer than 100 characters.

## Tables (`com.dispand/primitives`)

One file per table, named as you like with the extension `.json`. From `examples/law-firm/com.dispand/primitives/matters.json`:

```json
{
  "name": "Matters",
  "primitive": true,
  "fields": [
    { "name": "Clients", "type": "reference", "references": "Clients" },
    { "name": "Conclusions", "type": "long-text" }
  ],
  "parent": { "field": "Clients", "required": false }
}
```

| Field | Type | What it does |
| --- | --- | --- |
| `name` | text | Required. 1 to 100 characters. |
| `primitive` | true or false | Required. `true` makes the table primitive: changes to its rows are events a trigger can watch. |
| `fields` | list | The table's fields, at most 199: the `Name` field every table comes with counts towards the limit of 200. Empty when left out. Don't define a `Name` field. |
| `parent` | object | Makes each row belong to a row of another table: `field` (text, one of this table's `reference` fields) and `required` (true or false, whether every row needs a parent). |

A field takes these keys and no other:

| Key | Type | What it does |
| --- | --- | --- |
| `name` | text | Required. 1 to 100 characters, unique in the table (case ignored). Not `Name`: every table has it already. |
| `type` | text | Required. One of `text`, `long-text`, `number`, `checkbox`, `date`, `url`, `attachment`, `single-select`, `reference`. |
| `references` | text | The name of the table a `reference` field points to. Required for `reference` and refused for the other types. |
| `choices` | list | For `single-select` only, at most 100 entries of `id` (letters, digits, `-` and `_`, up to 64) and `label` (up to 100 characters). Ids must be unique, and so must labels (case ignored). |

A table is not imported when it breaks a rule above, or when its `parent`:

- is set on a table with `primitive` false;
- names a field that isn't a `reference` field;
- points to the table itself;
- points to a table that isn't a primitive table of this plugin.

A table takes with it every trigger that watches it when it is refused for two fields of the same name, `references` missing or on the wrong type, `choices` on a field that isn't `single-select`, or one of the four `parent` reasons above. When its file is refused for any other reason (an unknown key or field type, duplicate choices, a missing `required`), the trigger is still imported, and **Set up** looks for a workspace table of that name.

## Agents (`com.dispand/agents`)

One Markdown file per agent. The front matter is YAML, with no aliases. The body is the agent's system prompt, at most 100,000 characters. From `examples/law-firm/com.dispand/agents/intake-and-research.md`:

```md
---
name: Intake and research
description: Takes in each new client email, finds its client and matter, and researches it.
harness: cloud
skills: [legal-research]
tools: ["catalog:gmail", case-law]
bundles: [data]
tables: [Clients, Matters, Research]
---

Read each new client email, find its client and matter, research it and record what you found.
```

| Field | Type | What it does |
| --- | --- | --- |
| `name` | text | Required. 1 to 100 characters. |
| `description` | text | What the agent is for and when to consult it, at most 2,000 characters. |
| `harness` | `cli` or `cloud` | The kind of harness the agent is written for. It is a hint for the person who sets the agent up, who picks the harness. |
| `skills` | list of text | Names of the plugin's skills. |
| `tools` | list of text | Each is the key of a server in `mcp.json`, or `catalog:<id>` for an entry of Dispand's tool catalog (`catalog:gmail`). At most 50. |
| `bundles` | list | What its Jobs may do through Dispand's own tools: `data`, `configure`. |
| `tables` | `all` or a list of text | The tables its Jobs may work on, by name: the plugin's or the workspace's. At most 100. Left out, it is `all`. |
| `consults` | list | The other agents of the plugin it may consult, each `agent: <name>`. At most 50. An `ask` key is read and ignored. |
| `consultMode` | text | `disabled`, `auto` or `whitelist`. Left out, it is `whitelist` when `consults` has entries and `disabled` otherwise. |
| `escalateMode` | text | `disabled`, `auto` or `whitelist`. Left out, it is `disabled`. A plugin can't name the people an agent may ask. |
| `selfLearning` | list | Where its Jobs may write memory: `agent`, `data`, `workspace`. Setting it is a grant. |
| `preferAgents` | true or false | Its `ask` tool says to ask an agent before a person. |

The harness, model, effort and tool permissions are not in the file: the person who sets the agent up chooses them. A key that isn't in the table makes the agent not imported. An agent is also not imported when it names a skill, a server or a catalog entry that doesn't exist, consults itself or an agent that isn't in the plugin, has no front matter or invalid YAML, or has a prompt over the limit.

## Triggers (`com.dispand/triggers`)

One JSON file per trigger. From `examples/law-firm/com.dispand/triggers/research-recorded.json`:

```json
{
  "agent": "Drafting",
  "name": "Research recorded",
  "instructions": "Draft the reply.",
  "config": { "kind": "primitive", "table": "Research", "operations": ["created"] }
}
```

| Field | Type | What it does |
| --- | --- | --- |
| `agent` | text | Required. The name of an agent of the plugin. |
| `name` | text | Required. 1 to 100 characters. |
| `instructions` | text | Added to the Job's prompt for this trigger, at most 100,000 characters. Empty when left out, which **Set up** refuses for every trigger but a `manual` one with `placement` `chat`. |
| `concurrency` | text | `parallel` (the default) or `one-at-a-time`. With `one-at-a-time`, a schedule that fires while a Job of the trigger is active is skipped; events and items wait their turn. |
| `rateCap` | whole number | The most Jobs an hour for a table, poll or webhook trigger, 1 to 1,000. The default is 60. |
| `config` | object | Required. What starts the trigger: one of the four kinds below, with no other key. |

The kinds of `config`:

| `kind` | Fields |
| --- | --- |
| `manual` | `placement`: `chat` or `button`. |
| `schedule` | `cron` (5 fields: minute, hour, day, month, weekday) and `timezone` (an IANA zone such as `Europe/Paris`), each text of at most 100 characters. An install doesn't check them: **Set up** refuses the trigger when they are wrong and makes nothing after it, and the check below says so first. |
| `primitive` | `table` (the name of a table, the plugin's or the workspace's), `operations` (1 to 3 of `created`, `updated`, `deleted`) and optionally `fields` (names of fields of the table, 1 or more: for `updated`, only a change to one of them fires). For a table of the plugin, only fields its file defines: not the built-in `Name`. |
| `poll` | See below. |

A `poll` calls an action of a tool on a timer and starts a Job for each new item it returns. From `examples/law-firm/com.dispand/triggers/new-client-email.json`:

```json
{
  "agent": "Intake and research",
  "name": "New client email",
  "instructions": "A new email arrived.",
  "config": {
    "kind": "poll",
    "catalog": "gmail",
    "action": "search_threads",
    "arguments": { "query": "in:inbox after:{{lastPollEpoch}}", "pageSize": 50 },
    "itemsPath": "threads",
    "idPath": "id",
    "continuation": { "path": "nextPageToken", "argument": "pageToken" }
  }
}
```

| Field | Type | What it does |
| --- | --- | --- |
| `server` or `catalog` | text | Exactly one. A server's key in `mcp.json`, or the id of a catalog entry (`gmail`, without `catalog:`). |
| `action` | text | Required. The tool's action to call, at most 200 characters. |
| `arguments` | object | The call's arguments, at most 16 KiB as JSON. `{{lastPoll}}` stands for the time the newest item was found and `{{lastPollEpoch}}` for that time in seconds since 1970. |
| `itemsPath` | text | Where the list of items is in the result, with dots between keys. Empty: the result itself. |
| `idPath` | text | Required. Where each item's id is. A Job starts for each id not seen before. |
| `interval` | whole number | Seconds between polls, 60 to 86,400. The default is 300. |
| `continuation` | object | How to read the next page: `path` (where the token is in the result), `argument` (the argument that takes it) and optionally `query` (when the token is a link, the name of the query parameter that holds it). |

A trigger is not imported when it breaks a rule above, names an agent that isn't imported, watches a table of the plugin that is refused for one of the reasons that take its triggers with it (see Tables), or that is not primitive, names a field the table doesn't have, watches a table named `Interaction` (no trigger can; the table is imported), uses an operation other than the three, or names a server or catalog entry that doesn't exist. A trigger made from a definition is on once the person has set it up. A webhook trigger can't be written in a plugin.

## Limits

| What | Limit |
| --- | --- |
| Files and folders one read looks at | 20,000, and 64 MiB read in all. Past it the plugin is refused. |
| `plugin.json`, `mcp.json` | 1 MiB each. |
| Skills in a plugin | 200 (more refuses the plugin). |
| One skill | 500 files, 2 MiB a file, 8 MiB in all. |
| The skills installed from a plugin, all together | 500 files and 8 MiB. Past it the install is refused: tick fewer skills. The check counts all the plugin's skills, as the install sheet ticks them all. |
| MCP servers | 100 (more refuses the plugin). |
| Each of tables, agents and triggers | 100 files (more refuses the plugin), 2 MiB a file. |
| Fields in a table | 199, besides `Name`. |
| Items listed as not imported | The first 200 are listed, the rest counted. |
| Files kept for a `stdio` server | 500 files and 11 MiB. A larger plugin installs without them and can't add its `stdio` servers. |

Text in a definition file can't hold a NUL character or a lone surrogate half. The file holding one is not imported.

## What is never imported, and why

Dispand imports files. It doesn't run what the plugin brings, because you haven't approved it.

- `hooks/`, `commands/`, `bin/`, and `agents/` or `.mcp.json` at the root: a plugin with a `plugin.json` has no place for them. The workspace import doesn't read them and the install sheet doesn't list them. A plugin installed natively (for example one listed through `marketplace.json`) has its hooks read and shown on the install sheet, except `PreToolUse` and `PermissionRequest` hooks, which never run. The others run only in a container runner, once a manager grants the plugin to an agent.
- A `stdio` server isn't imported as a workspace tool: it runs a command, so it becomes a runner tool that a person allows on a runner.
- A file in `com.dispand/` outside `primitives/`, `agents/` and `triggers/` is not read. A file in those folders with another extension than the folder's is listed as not imported.
- Links are never followed. A symbolic link is listed and left out.
- Another extension namespace than `com.dispand` is ignored.
- A definition grants nothing. It is registered on install and made only when a person sets it up (see [Plugins](plugins.md#set-up-a-plugins-definitions)).

## Check it

`npx dispand plugin check` reads your folder the way an install does and says what Dispand would import, before you push anything. It needs Node.js 26 or later. It reads only that folder, imports nothing and uses no network. The folder is the plugin's root.

```sh
npx dispand plugin check ./law-firm
```

For the example, it prints:

```text
Checked against Dispand 0.1.0.
law-firm: Set up would make
  3 tables: Clients, Matters, Research
  3 agents: Drafting, Intake and research, Matter upkeep
  3 triggers: Matter changed, New client email, Research recorded
  1 skill: legal-research
  1 MCP server: case-law
Everything would be imported.
```

The first line is the version whose rules it applied. Run the version your workspace runs with `npx dispand@<version>`.

A file that wouldn't be imported is listed with the reason, in the words the install sheet uses. So is a trigger that would be imported but that **Set up** would refuse: one without the `instructions` it needs, one with a `cron` or `timezone` that can't be read, one that watches a table its agent has no `data` on (`bundles` and `tables`), or a poll of a tool its agent's `tools` leaves out. Skills that are too large all together are listed as `skills`. Here the table's `Topic` field has `choices` but isn't a `single-select`, and the trigger that watches the table goes with it:

```text
Checked against Dispand 0.1.0.
law-firm: Set up would make
  2 tables: Clients, Matters
  3 agents: Drafting, Intake and research, Matter upkeep
  2 triggers: Matter changed, New client email
  1 skill: legal-research
  1 MCP server: case-law
Not imported:
  com.dispand/primitives/research.json: Its field “Topic”: only a single select has choices
  com.dispand/triggers/research-recorded.json: Its table “Research” is a definition of the plugin that wasn't read
2 files wouldn't be imported. Fix them and run the check again.
```

| Exit code | Meaning |
| --- | --- |
| 0 | Everything would be imported. |
| 1 | Something wouldn't be imported, the plugin would be refused, a file or folder in it can't be read, or the folder isn't a plugin. |
| 2 | The command was used wrong. |

It doesn't look at a workspace: a table that a trigger names and the plugin doesn't hold is looked for when a person sets the plugin up. It reads every file in the folder, also those Git ignores, which an install never sees. If a build or a package manager left files there, check a fresh clone.

To check every push, run it in the plugin repository's CI. With GitHub Actions, put this in `.github/workflows/plugin.yml`, with the version your workspace runs in place of `<version>`:

```yaml
name: Plugin
on: [push, pull_request]
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v6
        with:
          node-version: 26
      - run: npx --yes dispand@<version> plugin check .
```

## Put it in a workspace

1. Put the plugin in a Git repository that people can reach over `https`, with the plugin's root as the repository's root.
2. In **Plugins**, add the repository as a marketplace: see [Add a marketplace](plugins.md#add-a-marketplace). A repository with a `skills/` folder is added as it is, and its plugin is listed under the repository's name. For a plugin with no skills, add a `.claude-plugin/marketplace.json` that lists it with `"source": "./"`.
3. Install it: see [Install a plugin](plugins.md#install-a-plugin). The install sheet lists what wasn't imported and why.
4. Click **Set up** to make the tables, agents and triggers: see [Set up a plugin's definitions](plugins.md#set-up-a-plugins-definitions).

To change the plugin later, push to the repository. People update from **Update**, as [Update a plugin](plugins.md#update-a-plugin) describes.
