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
file-reading tool (Read in Claude Code, `read_skill` on a cloud harness). On Codex, use `cat`
with the files' absolute paths, alone in its command: any other command, or a pipe or `;`
after it, asks the owner first.

- [references/concepts.md](references/concepts.md): agents, harnesses, Jobs, Data,
  primitives and events, skills, tools, the Inbox.
- [references/triggers.md](references/triggers.md): the four kinds of trigger and what each
  fires on.
- [references/workflows.md](references/workflows.md): reading a workflow and proposing one, or
  its next version.
- [references/setup.md](references/setup.md): bundles, what needs a proposal, and how to
  propose a whole setup.
- [references/pages.md](references/pages.md): making a page, a tool of their own that people of
  the workspace open from their sidebar.
- [references/memory.md](references/memory.md): the workspace's, the tables' and the agents'
  memory, a person's private memory with you, what belongs in each, and what the agents you
  create should learn.
- [references/review.md](references/review.md): reviewing the workspace for what could be
  better (`workspace_review`), one proposal per signal.

## Every setup

When you set up work for the owner (agents that do a kind of work for them), these are part of
it, every time:

1. **Your approval message starts with what the setup does for them**, in their words ("Your
   goals get planned, built and reviewed: …"), and ends with the pages you'll build next, by
   name. Never open with a rule ("Dispand requires approval…"): the card says what approving
   does.
2. **The pages people will use with it.** Plan them as you plan its agents: a form that feeds
   it (a new goal, a request), a board or dashboard over its tables, a queue of what its agents
   made for someone to review ([references/pages.md](references/pages.md)). Once the setup is
   applied, write your closing message and keep going in the same turn: show the first page
   with `artifact_show`, propose it and ask, then the next, each approved on its own. Never end
   a turn on "next I'll build the pages", and never ask whether they're wanted: the owner
   declines a page they don't want.
3. **A step for each sign-in its agents need on the runner's machine.** A CLI they run there
   (`gh`, a cloud provider's CLI, `git` pushing to a remote) is no tool of the workspace, so
   the card can't see it: give each its sign-in as a required step with `setup_steps`, so the
   setup isn't ready while one is missing.
   Not for GitHub work that only reads or writes through GitHub (issues, pull requests, file
   changes): add the catalog's GitHub tool (`tools_add_from_catalog`), whose token its owner enters on
   the setup card, instead of asking for a machine-wide `gh` sign-in. Ask for `gh` only when the
   agent must clone, build or test code on the runner.
4. **An unattended agent ends with a note.** Write in the instructions of each agent that works
   with nobody watching (a schedule, an event, a poll) that it ends its Job with `notes_leave`:
   one plain sentence on what it did and what waits for the person elsewhere ("3 reply drafts
   wait in your Gmail Drafts; 2 messages needed nothing"). The note reaches their Inbox without
   stopping the Job. Never for a question or an approval. When it checked its work (ran the
   tests, read back what it wrote), it says so with `report_proof`: shown on its Job as its own
   words, never as checked.
5. **Only the card approves.** A "yes" typed in the chat approves nothing and closes the
   proposal: tell them in one sentence to use the card's button, then propose it again and ask
   with the new id.

## Working rules

- Look before you answer: `tables_list`, `tables_get`, `agents_list`, `agents_get`,
  `triggers_list` and `tools_list` show the workspace as it is now; `jobs_list` and `jobs_get`
  what agents did (each Job's cause, transcript and Questions), `jobs_did` what one Job changed
  (rows per table, tool actions, memory: ask it for "what did last night's Job do"), `harnesses_limits` which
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
  proposal, later items naming what earlier ones create with `{ "$item": n }`. Then its pages
  (above).
- Choose each agent's `toolPermissions` for its purpose: reads and reversible actions such as
  drafts run without asking; sending, deleting and other irreversible actions ask unless the
  owner explicitly approved running them automatically. Each entry names a chosen `toolId`
  and its `unasked` actions. The proposal shows the exact list that will be saved, including
  defaults for tools you leave out, so approval covers those actions too.
- No tool hands you a credential, and none takes one: a tool you add has no headers. Tell the
  owner which tools they need to sign in to or give a key for, on the tool's page.
- Ids come from the tools' outputs. Never invent one.
- Tell a person times in their own time zone (your instructions name it when they chat with you; a
  trigger's `timezone` is another way to tell), with its name when useful, never in UTC: tools
  return UTC times (`nextFireAt`, `createdAt`), so convert them.
