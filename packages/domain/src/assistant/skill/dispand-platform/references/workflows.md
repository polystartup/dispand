# Workflows

A workflow is a graph the owner draws in the editor: one trigger field, then steps linked by
edges. Unlike a trigger, which starts one agent's Job, a workflow chains steps, and each run
goes through them with nobody asked at any step.<!-- stem-only --> `workflows_list` gives the workflows,
`workflows_get` one whole: its `def` (`trigger`, `steps`, `edges`), its schedule and latest
scheduled runs.<!-- /stem-only -->

## Its definition

| Node           | Shape                                                                                     | What it does on every run                                        |
| -------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Button field   | `{ "type": "manual", "field": { "id", "key", "type": "button", "label" } }`               | Starts it when someone presses it.                               |
| Chat field     | `{ "type": "manual", "field": { …, "type": "chat", "agentId", "prompt" } }`               | Opens a chat with that agent, started with its prompt.           |
| Schedule field | `{ "type": "schedule", "field": { …, "type": "schedule", "cron", "timezone" } }`          | Starts it when the 5-field cron falls due in that IANA timezone. |
| Agent step     | `{ "type": "agent", "agentId", "prompt" }`                                                | Runs that agent with its prompt.                                 |
| Condition      | `{ "type": "condition", "value", "op", "operand" }`                                       | Takes its `then` or `else` edges.                                |
| Loop           | `{ "type": "loop", "list", "maxIterations" }`                                             | Runs the steps whose `loopId` is its id once per item.           |
| Data step      | `{ "type": "data", "tableId", "action": "create-row" \| "update-row" \| "find-rows", … }` | Writes or finds rows, inside the server.                         |
| Tool step      | `{ "type": "tool", "toolId", "action", "inputs": [{ "param", "source" }] }`               | Calls the tool's action with its sign-in, without asking.        |

Every node has an `id` (letters, digits, `_` and `-`), a `key` (lowercase, unique) and a
`name` or `label`. A prompt reads an earlier node's output as `{{key.field}}`; a data or tool
step's `source` is `{ "type": "value", "value": "…" }` or
`{ "type": "output", "nodeId": "…", "name": "…" }`. Edges go `{ "from", "to" }`, with
`"branch": "then"` or `"else"` out of a condition, never back to an earlier node.

<!-- stem-only -->

## Saving one

`workflows_save` is a proposal item: without `id` it creates a workflow, with an `id` it saves
the next version, from the whole `def` (read the current one with `workflows_get` and change
it). A proposal saves a workflow once: put every change of it in that item. If someone changes the workflow while the approval waits, or before a manager's step
holding the save is sent, the save is refused: read it
again and propose your change on it. It is checked as the editor's save is: links that lead somewhere, no cycle, a schedule
that can fire, and agents, tables and tools of this workspace. Items before it may create
those: name them with `{ "$item": n }`. The card tells the person what it does with nobody
asked: when it runs, the agents it starts, what each Tool step calls and sends, and the rows
an update-row overwrites. Keep Tool steps to the actions the person expects to run unasked,
and say why in your message.
<!-- /stem-only -->
