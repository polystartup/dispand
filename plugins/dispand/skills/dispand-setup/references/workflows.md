# Workflows

A workflow is a graph the owner draws in the editor: one trigger field, then steps linked by
edges. Unlike a trigger, which starts one agent's Job, a workflow chains steps, and each run
goes through them with nobody asked at any step.

## Its definition

| Node | Shape | What it does on every run |
| --- | --- | --- |
| Button field | `{ "type": "manual", "field": { "id", "key", "type": "button", "label" } }` | Starts it when someone presses it. |
| Chat field | `{ "type": "manual", "field": { …, "type": "chat", "agentId", "prompt" } }` | Opens a chat with that agent, started with its prompt. |
| Schedule field | `{ "type": "schedule", "field": { …, "type": "schedule", "cron", "timezone" } }` | Starts it when the 5-field cron falls due in that IANA timezone. |
| Agent step | `{ "type": "agent", "agentId", "prompt" }` | Runs that agent with its prompt. |
| Condition | `{ "type": "condition", "value", "op", "operand" }` | Takes its `then` or `else` edges. |
| Loop | `{ "type": "loop", "list", "maxIterations" }` | Runs the steps whose `loopId` is its id once per item. |
| Data step | `{ "type": "data", "tableId", "action": "create-row" \| "update-row" \| "find-rows", … }` | Writes or finds rows, inside the server. |
| Tool step | `{ "type": "tool", "toolId", "action", "inputs": [{ "param", "source" }] }` | Calls the tool's action with its sign-in, without asking. |

Every node has an `id` (letters, digits, `_` and `-`), a `key` (lowercase, unique) and a
`name` or `label`. A prompt reads an earlier node's output as `{{key.field}}`; a data or tool
step's `source` is `{ "type": "value", "value": "…" }` or
`{ "type": "output", "nodeId": "…", "name": "…" }`. Edges go `{ "from", "to" }`, with
`"branch": "then"` or `"else"` out of a condition, never back to an earlier node.

