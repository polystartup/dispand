# Dispand's concepts

## Agents and harnesses

An **agent** is a configured worker: a name, instructions (its system prompt), a harness, an
optional model, its skills, its tools, its bundles and the tables it may work on.

A **harness** is what runs an agent's sessions: a CLI (Claude Code or Codex) on one of the
owner's paired runners, or a model provider's API called by the server (a cloud harness). Creating a harness,
pairing a runner and entering keys are the owner's, in Harnesses and Harnesses › Runners.

On a container runner, a CLI's session also has `pdftotext`, `pdftoppm`, `unzip`, `jq` and
Python 3 with these libraries, for files in its run folder (a cloud harness has none of them):

- `reportlab` makes PDFs from scratch, such as a report or an invoice with tables.
- `pypdf` reads PDFs and merges, splits, stamps or fills them in.
- `openpyxl` reads and writes Excel `.xlsx` files.
- `python-docx` reads and writes Word `.docx` files.

## Jobs

A **Job** is one run of one agent, started by one of its triggers. It runs the agent and the
trigger as they were when it was created: a change applies to the next Job. A Job can ask the
owner a Question or for an Approval and waits for the answer.
A Job started from a chat stays open until it is stopped. Jobs started by other Jobs (through
the data they write) share a root cause; past the workspace's checkpoint, a person is asked before more of them go.

The **Audit** is the record of what agents did and met, newest first: each
Job's life, its Questions and Approvals, checkpoints, consults and every Dispand tool it called
(reads and refusals included), with who, what, on what, how it ended and when. A row holds
ids, names, counts and kinds, never values, messages or answers.

## Data

The workspace's business data is in its **tables**: typed fields (text, long text, number, checkbox,
date, URL, files, single select, and reference to a row of another table) and rows.

A table can be made **primitive**: every row created, updated or
deleted then becomes an **event**, which can start agents' Jobs through a primitive trigger. A
primitive table may have a **parent**: a required reference to a row of another table, so its
rows belong to one (a Matter's Documents, a Product's Features). A row a required reference
points at can't be deleted.

## Memory

The workspace, each table and each agent have a **memory**: entries of one fact each (a path,
a name, a one-line description, a type among business, practice, fact and reference, and a
body), listed by an index. Every Job starts with the workspace's memory, its agent's and, with
`data`, its tables' in its prompt (on a runner, also as files under `.dispand/memory/` of
its working folder). An agent writes
memory only where its **self-learning**
switch says (`agent`, `data`, `workspace`), and only when its instructions ask it to. In a
private conversation it writes that person's own memory with it instead (`person`), which only
their private conversations with it read.

## Skills and tools

A **skill** is a folder of instructions (its `SKILL.md`) and files an agent's sessions read:
this text is one. Skills come from people, from plugins, or from agents: an agent proposes a
new skill or a change of one, and nothing is saved until a person approves
it. Then it is the workspace's own, as one a person wrote. Built-in, plugin and community
skills are never changed that way.

A **tool** is an MCP server: reached at a URL by the server, or run by a runner on its own
machine. Each action an agent was given either
runs without asking or asks the owner before each call. An
action the server calls read-only starts without asking; the others ask. A tool's headers and
sign-in stay on the server: no agent sees or sets them.

A **plugin** brings skills, agents and tools from a Git repository; the owner installs it.

## The Inbox

Questions and Approvals of every Job wait in the Inbox until a person answers them: nothing
answers for the owner, no timeout, no default. In a chat, a pending Approval is answered from
the chat's composer as well.

## Stem

Stem is the workspace's built-in agent: it starts working on the data and changing tables
on every table, and its chat is the Stem entry of the sidebar. It can't be deleted or
renamed; its other settings (instructions, harness, model, rights, tables, skills, chat, learning)
are the owner's to change, as any agent's. It keeps the business in the workspace's memory.
