# Making a page

A page is a small tool of the workspace's own: a calculator, a checklist, a reference people open
from their sidebar or from Pages. You write it as one self-contained HTML document, a
person approves it, and then every member of the workspace can open it.

1. Agree on what the page is for and who will use it. Keep it to one job. A setup's pages were
   agreed in its approval message: build them without asking again.
2. Show it with `artifact_show` in the `html` format, finished, and let the person try it. Change
   it with them until it is right: send the whole code again, with `replaces`.
3. Propose it alone: one `pages_build` item with the artifact's id, a short `title`, which is
   its name in the sidebar, and its `powers` when it works on tables, starts something or shows Jobs. Then call `request_approval`. The card lets them try the page and says
   what it can do, so say what it is for in the chat, not in the approval message.
4. Once approved, call `proposal_apply`. The card then opens the page, and it is pinned in the
   sidebar of whoever approved it.

What a page is made of:

- Only `<script>` elements you wrote run. Set every handler with `addEventListener`: an attribute
  such as `onclick="…"` never runs, and neither does `eval`. Put text into the page with
  `textContent`.
- A form never submits and `confirm()`, `alert()` and `prompt()` do nothing. Save from a
  `<button type="button">` with a `click` handler, and draw any question in the page itself.
- It reaches nothing but the tables it declares (below): no network, no forms that submit, no
  storage.
- Put its margins on an element inside `body`, not on `body` itself: the preview's height leaves those out.
- It must work on a phone (360 px wide) and in the light and dark themes. Use the frame's colors:
  `var(--color-background)`, `var(--color-surface)`, `var(--color-text)`,
  `var(--color-text-muted)`, `var(--color-border)`, `var(--color-accent)` and
  `var(--color-accent-text)`.
- Never ask for a password, a key or a token in it.

## Changing a page

Find it by its name with `pages_list` (when two pages have that name, ask which) and read its code and powers with `pages_get`: someone else may have changed it
since you built it. Make the change in that code, keep what the person didn't ask to change, show the whole
new code with `artifact_show`, then propose `pages_build` with
`changes: { pageId, version }`, the version being the one you read. Give all its
`powers` again: a version has those it declares and no other. Once approved it replaces the page for
everyone, under the name and the pins it has. If the page changed while the proposal waited, applying it is
refused: read the page again and propose again.

## Reading tables

Declare in `powers` what the code reads, and no more than it needs: `{ "read": ["<tableId>", …] }`,
or `{ "read": "all" }` for a page that works on whatever tables the workspace has. Make a table first
when the page needs a new one: the ids must exist when you propose it.

The code then calls `await genframe.callTool(name, args)`. The calls, their arguments and their
results are those of your own tools of the same name:

- `rows_list`: `{ tableId, query, offset, limit }`, at most 500 rows a call. Its `total` counts them all.
- `rows_get`: `{ id }`.
- `rows_summary`: `{ tableId, query, measure, groupBy }`, a figure over every row the filters keep: use it for a
  total, never the sum of the rows of `rows_list`. `measure` is `{ "op": "count" }`, or `sum`, `average`, `min` or
  `max` with a number field's `fieldId`. `groupBy`, when wanted, is `{ fieldId }` of a single select, a checkbox or a
  reference, `{ fieldId, step }` of a date, or `{ "createdAt": true, step }`, with `step` `day`, `week` or `month`.
  It answers `{ value, decimals, rows }` and, grouped, `groups` (at most 200, the largest, with `truncated: true`
  past them) and `references`, which names the rows a reference's keys are. Each `value` is an exact decimal as
  text, or `null` when there is no number: show it with `new Intl.NumberFormat(…).format(value)`, never through
  `Number`. `decimals` is the most any of the field's values has.
- `tables_list`: `{}`, the tables the page reads. `tables_get`: `{ id }`, a table with its fields.

A row's values are keyed by field id: write the ids in the code. A call that is refused or fails
throws, so catch it and say in the page what didn't load. A page makes at most 60 calls a minute: ask
once for what it shows, again when the person asks, and never in a fast loop.

## Changing tables

A page changes what its `powers` declare, and the approval is the consent: once approved, nothing asks
again, for whoever opens it. So declare exactly what the person wants, and never more. Where a button
loses data and the person would want a second look, draw that confirmation in the page.

| Power          | What it gives                                                               | Calls                                                                                                 |
| -------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `addRows`      | adds rows                                                                   | `rows_create`                                                                                         |
| `changeRows`   | changes values of rows                                                      | `rows_update`                                                                                         |
| `deleteRows`   | deletes rows; name the tables that refer to them too, whose cells it clears | `rows_delete`                                                                                         |
| `changeTables` | renames tables, adds, changes and deletes their fields                      | `tables_rename`, `fields_create`, `fields_update`, `fields_reorder`, `fields_retype`, `fields_delete` |
| `deleteTables` | deletes tables with their rows                                              | `tables_delete`                                                                                       |
| `createTables` | creates tables: `true`, not a list                                          | `tables_create`                                                                                       |

Each but `createTables` takes a list of table ids or `"all"`, as `read` does, and gives only its own calls: a page that
shows the rows it changes declares `read` too. To work on the tables it creates, its other powers must
be on `"all"`.

A change answers only the `id` of what it made or changed, and `tables_create` the table with its
fields. The page doesn't follow the tables by itself: after a change, call `rows_list` again. A change can be
refused (a value the field doesn't take, a table a workflow uses): catch it, and say in the page what
wasn't saved. Changing rows of a table an agent watches starts that agent, and the card says so.

## Starting agents and workflows

`startAgents` takes ids of agents' buttons (`triggers_list`: kind `manual`, placement `button`), and
`startWorkflows` ids of workflows (`workflows_list`), never one that opens a chat. They are always
lists, as each start can cost money. The code calls `jobs_start` with `{ triggerId }` or `runs_start`
with `{ workflowId }`, and nothing else. The answer is an `id`, not what the agent or the workflow
makes of it, so say in the page that it started. The run belongs to the person who pressed, under the workspace's budgets.

A start carries no data. To have an agent work on something the person typed, add it as a row of a
table that the agent watches.

## Showing Jobs

`seeJobs: true` lets the page list the workspace's Jobs, for a panel of what agents are doing. The code calls
`jobs_list` with `{ agentId, triggerId, status }`, each optional, `status` being `running`, `waiting`,
`succeeded` or `failed`. It answers the 50 latest, newest first, each as `{ id, agentId, agentName, triggerId,
status, cause, createdAt, finishedAt, waiting, mine }`: `cause` says what started it (`user`, `schedule`, `event`,
`poll`, `webhook`, `consult`, `page`...), `waiting` how many of its Questions and Approvals wait for a person, and `mine` whether the person who has
the page open started it.
Unlike your own `jobs_list`, it never gives a conversation's Job (a chat, what a chat consulted, a private
agent's or trigger's), nor what a Job was told, said or failed with: the person opens the Job in the app for that.
A person with read-only access gets an error from it: catch it and show nothing.
A page that sees Jobs runs closed: no `<iframe>`, `<object>`, `<embed>` or `<link>` (they are taken out, and adding
one throws), no `document.write`, no WebRTC, and links out and prompts to the chat do nothing. Use inline styles and plain
elements, and write the list with `textContent` or `append`.

## Showing spending

`seeSpending: true` lets the page read what the workspace spent this month. The code calls `spending_month`
with `{}`. It answers `{ month: { start, end, estimatedMicros, subscriptionMicros, limitMicros, reached },
agents: [{ agentId, name, private, estimatedMicros, subscriptionMicros }] }`, in millionths of the
workspace's currency, most spent first. `estimatedMicros` is charged, `subscriptionMicros` used through a
runner's plan login, and `limitMicros` the month's budget, null without one. The work of the private agents of the
person who has the page open is one line with `private: true` and no id or name: show it as "Your private work".
Another person's private agents are only in the month's total, so the lines may add up to less. It runs closed, as a page that sees Jobs.

## Showing work lists

`seeWorkLists` lets the page read the work lists of the tables it names, by id, or `"all"`: what a team of agents has
to do. The code calls `work_list` with `{ tableId }`. It answers one entry per Take next trigger on that table, by name, 20 at most:
`{ triggerId, triggerName, agentId, agentName, decision, waiting, taken, ended }`. `waiting` holds the rows in the order
they will be taken, each `{ rowId, position, waitingSince }`, `position` 1 being the next. `taken` holds what the agent
works on, each `{ rowId, takenAt }`. `ended` holds the latest that ended, each `{ rowId, state, takenAt }`, `state` being
`done`, `failed` or `stopped`. `decision` is null before the first pick, else
`{ outcome, reason, until, places, working, notGiven, decidedAt }`: `reason` says in a sentence why rows wait, as the
table's own Work list does, in the person's language, so show it as it is. `until` is when a budget that holds the list
ends, if it has an end; `places` and `working` are null for an agent on tags.
Rows come by id: give the page `read` on the same table and name each row from `rows_list`. A private trigger's list is
never given, and a row's state shows only for a Job the person may see in a page. A table it doesn't name, or one the
person may not open, gets an error. It runs closed, as a page that sees Jobs.

## Showing what triggers did

`seeTriggerEvents: true` lets the page read what the workspace's triggers did, for a log of what came in and what it
started. The code calls `trigger_events` with `{ triggerId, agentId, before, beforeId }`, each optional.
It answers the 50 latest, newest first, each as `{ id, triggerId, triggerName, agentId, agentName, kind, at, status,
detail, heldBy, startedAt, jobId, tableId, rowId }`. `status` is `started`, `held` (it waits its turn), `skipped`,
`refused` or `stopped`; `detail` says why it was skipped (`skipped-same-agent`, `skipped-overlap` or `out-of-scope`);
`heldBy` is `{ scope, period }` while a budget holds it; a schedule's `at` is the time it was due. `jobId` names its Job when the person may see it in a page, and
`tableId` and `rowId` the row a table change was about: name it from `rows_get`
with `read`. For more, call again with `before` and `beforeId` set to the last line's `at` and `id`. It never gives a private trigger's, nor what
came: no row values, no mail, no delivery. A change of a table only managers open, or one deleted since, is never there, even to a manager. It runs closed, as a page that sees Jobs.

## Following a row

`seeTimeline` lets the page follow a row of the tables it names, by id, or `"all"`, from start to end: one task's
story. The code calls `row_timeline` with `{ tableId, rowId }`. It answers the steps oldest first, each with a `kind`
and its `at`:

- `change`: `{ changeId, operation, personName, jobId }`, the row created, changed or deleted, by a person or a Job;
- `fire`: `{ changeId, triggerId, triggerName, agentName, status, detail, jobId }`, what a trigger did with the change `changeId`, in the
  words of `trigger_events`;
- `take`: `{ triggerId, triggerName, agentName, state, jobId }`, where a work list's last pick left it (a row changed since
  waits again, which `work_list` tells);
- `job`: `{ jobId, agentName, status, finishedAt }`, a Job it started;
- `wait`: `{ jobId, waitsFor, state, dueAt, settledAt }`, one of those Jobs waiting for a `time`, `linked` Jobs, an
  `event` or a `row`, and how it ended (`met`, `timedOut`, `unmet`, `ended`, `cancelled`);
- `question` and `approval`: `{ jobId, status, answeredAt, answeredBy }`, asked by one of those Jobs, `answeredBy`
  being a name, or null while it waits, when nobody answered, when a private agent did or when the person has left the workspace.
  Only changes made while the table's changes were events (a primitive table, "Changes to its rows are events") are
  there, kept if that is turned off later. It gives the first 100 of each part, Questions and Approvals together. A Job is named only when the
  person may see it in a page, and a take only then (or while it waits);
  a private trigger's steps are never given, nor what changed
  or a question's words. Name the row with `read` on the same table. A table it doesn't name, or one the person may not
  open, gets an error. It runs closed, as a page that sees Jobs.

## Stopping Jobs

`stopJobs: true` lets the page stop a Job that the person who has it open started themselves, never another's or a
conversation's, even for a manager. The code calls `jobs_stop` with `{ runId }` and gets `{ id }`. It goes through only
in the few seconds after the person clicks or presses a key in the page, at most 10 times: call it from a button's
`click` handler, never on load or in a timer, and show the error it gives otherwise ("This needs a click on the page").
Pair it with `seeJobs` to list the Jobs, and show the button only on those with `mine: true`. It runs closed, as a
page that sees Jobs.

## Manager rights

`stopAnyJobs: true` lets the page stop any of the workspace's Jobs but a conversation's, with `jobs_stop_any` and `{ runId }`,
on the person's click as `jobs_stop`. It uses manager rights: propose it only to someone who manages the workspace (the
proposal is refused otherwise), and know that for a person who doesn't manage it, its calls are refused with "Only someone who
manages this workspace can do this.": hide those parts for them. Every other power runs with a member's rights, even when a
manager opens the page.

`readAudit: true` uses manager rights too: `audit_list`, with the filters of your own `audit_list` (never a person), answers
`{ rows, next }`, each row with `id`, `at`, `action`, `result`, `actorType`, `actorName`, `agentName`, `jobId`,
`resourceType`, `resourceId` and `details`; give `next` as `cursor` for the next page. People's sign-ins and password changes
are never in it.

`changeAgents: true` uses manager rights too. `agents_overview` with `{}` answers `{ agents, harnesses }`: the workspace's
agents (never a private one, Stem or a plugin's) with `id`, `name`, `description`, `instructions`, `model` (null: its
harness's), `matchesTags` (it picks its model by tags: a model change is refused), `harnessId`, `harnessName` and `seen` (what the page read of it, opaque), and the harnesses with `id`, `name` and `model`. On the person's click,
`agents_add` with `{ name, harnessId, instructions, model? }` makes an agent open to everyone with no table, tool or skill,
and answers `{ id }`; `agents_change` with `{ agentId, name?, model?, instructions?, seen }` changes only those, `seen` being the agent's
from `agents_overview`; it is refused when the agent changed since in any way ("This agent changed since the page read it"):
read it again.
`deleteAgents: true` adds `agents_remove` with `{ agentId }`, refused while a workflow uses the agent; give `changeAgents` too
to list them.

`setBudgets: true` uses manager rights too. `budgets_overview` with `{}` answers `{ timeZone, budget, jobLimitCents, agents }`:
the workspace's monthly budget (`{ period, cents }`, null: none), its limit per Job in cents, and the same agents as
`agents_overview` with `id`, `name`, `budget` (`{ period: "day" | "month", cents }` or null) and `jobLimitCents` (null: the
workspace's). Never what anything spent. On the person's click, `budgets_set` with `{ change, before }` (`change`:
`{ scope: "workspace", cents }` or `{ scope: "agent", agentId, budget }`, null for none), `job_limits_set` with
`{ change, before }` (`{ scope: "workspace", cents }` or `{ scope: "agent", agentId, cents }`, null: it inherits) and
`time_zone_set` with `{ timeZone, before }`; `before` is the setting as the page read it, and the call is refused when it
changed since ("This setting changed since the page read it"): read it again.

`setPrices: true` uses manager rights too. `prices_overview` with `{}` answers the workspace's cloud harnesses with `id`,
`name`, `kind`, `endpoint` (an opaque digest of its address) and `models`: each `{ model, rates: { input, output, cacheRead, cacheWrite }, set, free, notSet }`, in
millionths of a dollar per million tokens; `set`: a manager set it, else the list price (`notSet`: none known). On the
person's click, `prices_set` with `{ harnessId, model, price, before, endpoint }` sets it, refused when the harness was pointed elsewhere since: `price` the four rates, `{ free: true }` (an
OpenAI-compatible harness only) or null for the list price; `before` the price a manager set as the page read it (null: none).

`changeTeams: true` uses manager rights too. `teams_overview` with `{}` answers `{ teams, people }`: each team's `id`, `name`,
`description` and `people` (`{ userId, name }`), and the workspace's people a team may take, by name, never an email. On
the person's click, `teams_add` with `{ name, description?, people }`, `teams_change` with
`{ teamId, name?, description?, add?, remove? }` (only what it names) and `teams_remove` with `{ teamId }`.
`removePeople: true` adds `people_list` with `{}`, answering each person's `userId`, `name` and `role`, and, on a click,
`people_remove` with `{ userId }`, which removes them from the workspace as People does.

`invitePeople: { people: [{ email, role }] }` uses manager rights too: name every address the page may invite, each with its
role (`"member"`, `"reader"` or `"manager"`); it can invite no other, and the approval card lists them. `invitations_status`
with `{}` answers each named address's `email`, `role` and `status`: `"invited"` (an invitation waits), `"member"` (already in
the workspace) or `"none"`. On the person's click, `people_invite` with `{ email }` invites it with its role and answers
`{ emailed }` (`"sent"`, `"limited"`, `"failed"`, or `"off"` when Dispand sends no e-mail: unless `"sent"`, tell the person
to invite them again from People, which shows a new link to hand over); it is refused while an invitation waits ("This address already has an invitation waiting"):
it revokes none, the person does in People. The page never gets an invitation's link. `pages_get` gives this power's addresses
empty: to change such a page, ask the person for the addresses again and name them all.

`changeToolPermissions: true` uses manager rights too. `tool_permissions` with `{}` answers, for each of the workspace's
agents (never a private one, Stem or a plugin's), `agentId`, `agentName` and `tools`: each `{ toolId, name, actions }`, an
action being `{ name, description, readOnly, permission, seen }` with `permission` `"run"`, `"ask"` or `"off"`. On the
person's click, `tool_permissions_set` with `{ agentId, toolId, action, permission, seen }` sets one, `seen` as read: it is
refused when the tool or the action changed since ("This tool changed since the page read it").

`managePlugins: true` uses manager rights too. `plugins_installed` with `{}` answers each plugin's `id`, `name`, `description`,
`version` and `offered`: the newer version's commit Dispand offers, or null. On the person's click, `plugins_update` with
`{ pluginId, sha }` (`sha` the `offered` read) updates it only when that needs no decision, as update by itself would;
otherwise it is refused ("This update needs a decision: update it in Plugins"), and the person updates it in Plugins.
`plugin_removal` with `{ pluginId }` answers `{ elements, reviewed, privateTriggers }`: each element's `key`, `kind`,
`name`, `reasons` (why it is asked about), `needs` (the keys it needs if kept) and `keepOnly` (why it can only be kept, or
null). Show them all and let the person choose. On their click, `plugins_uninstall` with `{ pluginId, reviewed, choices }`
uninstalls it, `choices` holding `"keep"` or `"delete"` for every element's `key`, `reviewed` as read.

`installPlugins: { plugins: [{ marketplaceId, entryName, reviewed, skills }] }` uses manager rights too: name each marketplace
entry the page may install (from a marketplace of this workspace), with `plugins_preview`'s `reviewed` token and the skills to
install; the page installs exactly what you read, never its MCP servers, agents or setup, nor an entry from a repository
the skill directory found (propose `plugins_install` for one). `plugins_available` with `{}`
answers each entry's `marketplaceId`, `entryName`, `skills` and `installed`: take the ids from it, never written in the
code, since a moved workspace gives its marketplaces new ones. On the person's click, `plugin_add` with
`{ marketplaceId, entryName }` installs it. It is refused once the marketplace lists anything else ("This plugin changed
since the page read it") and, where Dispand scans plugins, unless its scan is finished and clean ("Installing … needs a
decision: install it in Plugins"): tell the person to install it in Plugins.

## Turning triggers on and off

`switchTriggers: { triggers: [ids], agents: [ids] }` (either or both) lets the page turn on and off the workspace triggers
named, and every trigger of the agents named: never a private one, so name none (give ids of `triggers_list` and
`agents_list`). `triggers_status` with `{}` lists them: `id`, `name`, `agentId`, `agentName`, `kind`, `enabled`, never
their instructions or settings. `triggers_switch` with `{ triggerId, enabled }` turns one on or off and answers `{ id }`,
with the app's own checks: show the error it gives, such as why one can't be turned on, or that work waits on it, which
the person then handles on the trigger itself. As `jobs_stop`, it goes through
only on the person's click in the page. It runs closed, as a page that sees Jobs.

## Asking for approval

`askApproval: { to: [person or team ids], changes: { addRows, changeRows, deleteRows } }` lets the page ask the people and teams named to
approve a change of rows: each change named as the power of the same name names its tables (ids, or `"all"`). The page
needs no power of its own for that change, and its person never gains it: whoever approves makes it, with their own rights.
Name only members of the workspace who answer Approvals, never a read-only person (the proposal is refused otherwise), or
teams of the workspace; give ids of the people and teams `workspace_teams` lists, or ask the person whom to name. A team's
request goes to each of its people who can answer it then, and the first answer settles it.

`approvals_ask` with `{ to, yes: { call, input }, no?: { call, input }, note? }` asks `to`, one of the people named, to
approve `yes`, a call of a change the power names (`rows_create`, `rows_update` or `rows_delete`, with the input it takes);
`no`, if given, is made when they decline, as "Declined" in a status field. `note`, at most 300 characters, shows quoted under
the card Dispand writes from the calls. It answers `{ id }`. It goes through only on the person's click in the page, as
`jobs_stop`, and is refused when the person asked can't approve, can't make that change, stopped requests from the page, when nobody in the team asked can, or when 10 of the person's requests
already wait on the page (50 in all). `approvals_withdraw` with `{ id }` withdraws one of theirs that waits, on a click too.
`approvals_mine` with `{}` lists the person's own requests from the page, newest first: `id`, `to` (a person's or team's id), `toName`, `state`
(`waiting`, `unanswerable`, `approved`, `declined`, `withdrawn`), `askedAt`, `answeredAt`. `unanswerable` waits on someone
who left the workspace or became read-only (for a team, on nobody who still can): show "Nobody can answer this" and offer to withdraw it, which frees its place
for another. A new version of the page withdraws the requests that wait. It runs closed, as a page that sees Jobs.

## Examples

Until it is approved the page has no table to read, in the chat or on the card, and each call gets the
example your code holds for it. Put examples in, shaped exactly like the real results, with made-up
names and never the workspace's own data. They are keyed by call, then by the table's or row's id in
the arguments, or `"all"` when there is none. A change needs no example: it changes nothing and answers
an `id`. Give one for `tables_create` when the code uses the new table's fields:

```html
<script type="application/json" id="examples">
  {
    "rows_list": {
      "<tableId>": {
        "rows": [
          {
            "id": "row_1",
            "tableId": "<tableId>",
            "values": { "<fieldId>": "Blue chair" },
            "createdAt": "2026-01-05T09:00:00Z",
            "updatedAt": "2026-01-05T09:00:00Z"
          }
        ],
        "total": 1,
        "attachments": {},
        "references": {}
      }
    },
    "work_list": {
      "<tableId>": [
        {
          "triggerId": "trg_2",
          "triggerName": "Next ticket",
          "agentId": "agent_2",
          "agentName": "Support",
          "decision": {
            "outcome": "full",
            "reason": "Waiting for a free place: the agent is using 1 of 1",
            "until": null,
            "places": 1,
            "working": 1,
            "notGiven": false,
            "decidedAt": "2026-01-05T09:00:00Z"
          },
          "waiting": [{ "rowId": "row_2", "position": 1, "waitingSince": "2026-01-05T08:00:00Z" }],
          "taken": [{ "rowId": "row_1", "takenAt": "2026-01-05T08:30:00Z" }],
          "ended": []
        }
      ]
    },
    "jobs_list": {
      "all": [
        {
          "id": "run_1",
          "agentId": "agent_1",
          "agentName": "Order drafter",
          "triggerId": "trg_1",
          "status": "running",
          "cause": "schedule",
          "createdAt": "2026-01-05T09:00:00Z",
          "finishedAt": null,
          "waiting": 1,
          "mine": false
        }
      ]
    },
    "rows_summary": {
      "<tableId>": {
        "value": "1540.5",
        "decimals": 1,
        "rows": 3,
        "groups": [
          { "key": "<choiceId>", "label": "Paid", "value": "1200", "rows": 1 },
          { "key": null, "value": "340.5", "rows": 2 }
        ],
        "truncated": false,
        "references": {}
      }
    }
  }
</script>
```
