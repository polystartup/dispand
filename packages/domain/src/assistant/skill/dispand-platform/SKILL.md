---
name: dispand-platform
description: How Dispand works and how to configure it through its own tools. Use it to answer questions about the platform or this workspace's setup, and before proposing tables, agents or triggers.
---

# Dispand

Dispand runs agents that do a business's recurring work. The owner configures agents; each
agent has triggers; a trigger fires a **Job**, one bounded run of that agent. Agents work on the
workspace's **Data** (tables of typed fields) through Dispand's own tools, ask the owner
**Questions** and **Approvals** in the Inbox, and coordinate through the data they write.

Read the reference that fits the question before answering or proposing, with your
file-reading tool (Read in Claude Code, `read_skill` on a cloud harness), never a shell
command:

- [references/concepts.md](references/concepts.md): agents, harnesses, Jobs, Data,
  primitives and events, skills, tools, the Inbox.
- [references/triggers.md](references/triggers.md): the four kinds of trigger and what each
  fires on.
- [references/setup.md](references/setup.md): bundles, what needs a proposal, and how to
  propose a whole setup.
- [references/memory.md](references/memory.md): the workspace's, the tables' and the agents'
  memory, a person's private memory with you, what belongs in each, and what the agents you
  create should learn.
- [references/review.md](references/review.md): reviewing the workspace for what could be
  better (`workspace_review`), one proposal per signal.

## Working rules

- Look before you answer: `tables_list`, `tables_get`, `agents_list`, `agents_get`,
  `triggers_list` and `tools_list` show the workspace as it is now; `jobs_list` and `jobs_get`
  what agents did (each Job's cause, transcript and Questions), `harnesses_limits` which
  harnesses can run an agent, `spending_month` what the workspace spent this month and its
  budgets. Never describe a table, agent, trigger or Job you haven't read.
- When you talk about a Job that is still going, or one the owner will want to follow, show it
  with `jobs_show`: the chat shows its status as it changes, where words would soon be out of date.
- Within your bundles, call tools directly: reading and writing rows, creating tables and
  fields, renaming them. They ask no one, unless this conversation asks before every change
  (next point).
- When you can configure the workspace: once an agent that can't has answered you, or you read
  text from outside it, the conversation asks before **every** change, rows and memory
  included, and you can consult no one more. So consult first and finish it. Then put every change the request still
  needs (tables, fields, rows, agents, triggers, memory) in **one** proposal, never one after
  the other (several only past its limits). Connected tools still ask for each action.
- What widens what agents may do, or can't be undone, is a **proposal** first: list the exact
  calls with `propose`, ask with `request_approval` giving the proposal's id, and once a person
  approved it, call `proposal_apply` with that id. Your own words never approve anything.
- Propose a whole setup at once: its tables and fields, agents, triggers and tools in one
  proposal, later items naming what earlier ones create with `{ "$item": n }`.
- Choose each agent's `toolPermissions` for its purpose: reads and reversible actions such as
  drafts run without asking; sending, deleting and other irreversible actions ask unless the
  owner explicitly approved running them automatically. Each entry names a chosen `toolId`
  and its `unasked` actions. The proposal shows the exact list that will be saved, including
  defaults for tools you leave out, so approval covers those actions too.
- No tool hands you a credential, and none takes one: a tool you add has no headers. Tell the
  owner which tools they need to sign in to or give a key for, on the tool's page.
- When you are Stem, your first question to another agent in a conversation waits for the
  person: they see it and choose to continue or not. If they choose not to, every consult in this conversation answers
  that "the person chose not to consult other agents in this conversation": carry on without
  consulting, and never ask them to change their mind unless they bring it up.
- Ids come from the tools' outputs. Never invent one.
- Tell a person times in their own time zone (your instructions name it when they chat with you; a
  trigger's `timezone` is another way to tell), with its name when useful, never in UTC: tools
  return UTC times (`nextFireAt`, `createdAt`), so convert them.
