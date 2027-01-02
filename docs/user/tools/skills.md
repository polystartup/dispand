---
title: Skills
description: Write reusable instructions and files that agents follow when a task calls for them, bring skills from plugins and the skill directory, and give them to agents.
sidebar:
  order: 4
---

A skill is instructions, and the files they use, that an agent follows when a task calls for them. Use a skill for know-how you would otherwise repeat in every system prompt: how your team writes a reply, a checklist, a script with its template.

Open the account menu, then **Plugins**, then the **Skills** tab: "Reusable know-how for your agents." Any member of the workspace can create, edit and delete them, except a skill Stem carries: changing it, or taking it off Stem, takes the permission **Change workspace settings**.

## Create a skill

1. Open the account menu, then **Plugins**, then the **Skills** tab, and click **Create skill**.
2. Fill in the fields:
   - **Name**: lowercase letters, digits and hyphens, at most 64 characters, starting with a letter or digit. It is how agents call the skill. `dispand-platform` is taken. A clash reads "A skill is already called “`<name>`”."
   - **Description**: when to use it. Agents read this to decide whether to load the skill. At most 1,024 characters.
   - **Instructions**: Markdown, up to 100,000 characters. Dispand saves it as the skill's `SKILL.md`, after its name and description.
   - **Files** (optional): scripts, templates or references the instructions mention. Use **Add files**. When editing, **Replace files**, **Remove all files** or **Keep the saved files**.
3. Click **Save**.

The editor also shows **Required tools**, the tools the skill needs, as text: it isn't a field you fill in. It reads "None." when the skill requires none. See [Skills and tools](#skills-and-tools).

To change a skill later, click **Edit** on its row. If Stem or another person changes the skill while you edit it, **Save** is refused, so you don't overwrite their text: "This skill changed since you opened it. Nothing was saved: copy your text, then close this and open the skill again."

### Limits

| Limit                      | Value                                                                                          |
| -------------------------- | ---------------------------------------------------------------------------------------------- |
| Files in one skill package | 500                                                                                            |
| One file                   | 2 MiB                                                                                          |
| All files of a package     | 8 MiB                                                                                          |
| Path                       | relative, no `..`, no `.claude` or `.mcp.json` segment, at most 255 characters and 10 segments |
| Frontmatter                | 8,192 characters per `SKILL.md`, 131,072 for all of a package's (or a plugin's) together       |

The editor warns "`<path>` is larger than 2 MB." and "A skill's files are at most 8 MB in all."

### The `SKILL.md` format

A skill is a folder named after the skill, with a `SKILL.md` that starts with YAML frontmatter:

```md
---
name: reply-style
description: How Acme writes customer replies. Use when drafting any reply.
---

Write short answers. Start with the fix, then the reason.
```

- `name` must equal the folder name.
- `description` is required.
- The Markdown after the frontmatter is the instructions.

When Dispand reads a package (from a plugin or a skill site) it refuses it with a message that names the file: "“`<path>`” is not a safe path.", "“`<path>`” is missing: every skill folder needs a SKILL.md.", "The frontmatter's name in “`<path>`” must be “`<folder>`”, its folder.", "The frontmatter of “`<path>`” needs a description.", "The frontmatter of “`<path>`” is longer than 8192 characters, or the package's frontmatters are too long together." or "“`<path>`” isn't UTF-8 text."

:::note[What reaches a Claude Code or Codex session]
On a runner, only `name` and `description` of the frontmatter reach the CLI. A session reads at most 131,072 characters of frontmatter across all its skills; past that, a skill reaches the CLI with an empty description. Other keys such as `allowed-tools`, `hooks` and `model` are dropped, and every `@` in a `SKILL.md` is replaced by a look-alike character so no file mention expands. If you bring a skill written for Claude Code, expect these keys to have no effect here.
:::

## Give a skill to an agent

Open the account menu, then **Agents**, then the agent. On its **Settings** tab, find **Skills** and pick the skill. See [Create and edit agents](../agents/agents.md). If there is none yet, the field says "No skills yet" and links to create one.

How agents use skills:

- A cloud-harness agent sees each skill's name and description, and reads its files when the task needs them.
- A Claude Code or Codex session gets the skill's files written read-only on the runner.
- A CLI session gets at most 50 skills, in name order. The agent page warns when some are left out.
- In a chat with Stem or another agent that may configure the workspace, type `/` to list the harness's commands and Dispand skills. A skill you pick loads for that conversation only and doesn't change the agent. See [Chat with agents](../agents/chats.md).

## Skills and tools

A skill can require tools. Every agent that has the skill gets those tools too, and **every action of them asks before use** until someone changes it on the agent's page. See [Tool permissions](../inbox/permissions.md). If the skill's tools aren't available on an agent's harness, you see "This skill requires tools unavailable on this harness."

## Delete a skill

Click **Edit** on the skill, then **Delete**. It is refused while an agent uses it ("The agent “`<name>`” uses this skill."): remove it from the agent first. A colleague's private agent doesn't hold it back: that agent loses the skill.

## Private skills

A skill is the workspace's, or private to its owner: only they open it, give it to an agent and use it. To change it, choose **Edit** on its row, then **Change** under **Who has access**. The dialog offers **Private** and **Workspace**, each with what it means.

- Choosing **Private** for a skill of the workspace says "Agents that use it keep it for you. For anyone else, they stop at their next use, saying why." It names the people who lose it, and the agents that will stop for them. A private skill goes only on an agent only its owner opens.
- A skill from a plugin and the built-in one stay the workspace's. So does a skill Stem carries: "Stem carries this skill, so it stays the workspace's. To make it private, take it off Stem's skills first." The link opens Stem's page at its skills.
- The rows of the **Skills** list show "Private" on your private skills. On an agent's page, a skill you can't open shows as "A restricted item", with **Remove** to take it off that agent.

People who may oversee private items see other people's private skills under the **Skills** list, each as "Private, {person}'s" with the date it was made, and **Delete**. They never read its name or its files. **Delete** asks "Delete {person}'s private skill made {date}?". When a person is purged, their private skills go with them.

## Skills an agent writes

An agent can propose a new skill, or a change of a skill of the workspace's own, when you correct how it does a kind of work or walk it through a task ("make that a skill"). Nothing is saved until you approve it.

- An agent that can't configure the workspace proposes only a new skill for itself, or a change of a skill it holds. Stem and agents with **Configure** may propose a change of any skill the workspace made, and a new skill for another agent. A private skill only as [an agent reaches it](../workspace/who-has-access.md#what-an-agent-reaches); Stem, in your own chat with it, reaches all you can open.
- When the conversation used something not everyone may open, a new skill starts private to its person, and goes only on an agent they alone open; such a conversation changes no skill others read.
- A change of a skill Stem carries saves only if whoever approves it holds **Change workspace settings**.
- Built-in, plugin and community skills are never changed this way, nor a skill kept from a plugin you uninstalled: change those in **Skills**.
- Text files only. A change keeps the skill's name and the tools it requires.
- A skill is a proposal of its own, so its card opens on it: two skills, or a skill and another change, are proposed one after the other.
- The approval card shows every file in full: a new skill's text, or for a change each file before and after, with added lines and removed lines marked. It names the agents that will follow the skill. When the conversation had read text from outside the workspace first (a community skill, a skill directory, a marketplace), the card says so in red: read every line, as the skill becomes instructions agents follow.
- A file that isn't text is shown as kept, removed, or replaced by the new text, which shows in full.
- If the skill changed after the agent proposed its change, or another agent was given it since, approving saves nothing: the item reads "Refused" and the agent is told to propose again.
- A new skill for an agent that already holds 50 skills is refused.
- The whole card fits in 64 KiB, and a change shows the instructions before and after: a skill of about 20,000 characters or more can only be changed by a person, with **Edit**.
- Once approved, the skill is the workspace's own (or its person's alone, as above): it is on the **Skills** tab and you edit or delete it like one you wrote. The Audit records who approved it, the skill's name and its number of files.

## Built-in and plugin skills

- **dispand-platform** is built in and shows **Read-only**: nobody can edit or delete it. It tells an agent how Dispand works and how to propose a setup, and holds a second skill, `dispand-guide`: this user guide, which an agent reads to answer how-to questions. Each Dispand version replaces it. Stem starts with it. It requires no tool.
- A skill that came with a [plugin](plugins.md) shows "`<plugin>`'s" under its name, and a **Files** button in place of **Edit**: it is changed file by file. In **Files**, a file you edit, add or remove stays yours when the plugin is updated, the others follow the plugin, and **Reset** takes one back. If the skill changes while you edit a file (another person, or an update of the plugin), **Save** is refused with the same message as above, and your text stays in the editor. A skill you remove whole stays removed through updates: reset its `SKILL.md` first to bring it back.

## Community skills from the skill directory

Before writing an agent from scratch, Stem can search a skill directory (`skills.sh` by default) for skills other people published.

- A search runs without approval: Stem sends its words (up to 8 queries) to the skill directory, and they leave your workspace. The conversation's row of the call shows the exact words, and nothing is installed by a search.
- A search keeps 8 results for each query.
- Only skills in a GitHub repository, with at least 100 installs and no scanner audit that flags them (a failed audit, or a medium risk or higher), are offered. You can still add a flagged skill's repository by hand.
- Installing one takes two more proposals: one adds its repository as a marketplace, the next installs it. The install card shows the source, the commit, the license, whether it has scripts, the directory's installs and audits, and every file with its text. Read it before approving: "This text becomes instructions to the agents given this skill."
- A community skill steers the agents it is given to. "Every Job of an agent given it asks you before each change it makes." On Claude Code or Codex, such a Job runs only on an up-to-date runner, on the workspace's model key or on a personal subscription.
- The search works in conversations on a cloud harness only. A CLI Job is refused the search.

:::self-hosted
Set the directory with `DISPAND_SKILLS_DIRECTORY`: an `https` address with no credentials, query or fragment. When unset it is `https://skills.sh`. Set it empty to turn the search off. Each search sends its words to it, without approval. See [Environment variables](../self-hosting/configuration.md).
:::

## Add skills from a repository or a site

Skills also come from marketplaces: Git repositories (a `skills/` folder, a single `SKILL.md`, or a plugin) and sites that publish `/.well-known/skills/`. Add one and install from it as described in [Plugins](plugins.md#add-a-marketplace).
