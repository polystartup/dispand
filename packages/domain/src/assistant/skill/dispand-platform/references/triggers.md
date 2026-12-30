# Triggers

A trigger belongs to one agent and says what starts its Jobs and what the agent is told then
(its `instructions`, added to the Job's prompt). `triggers_list` gives an agent's triggers.
Every trigger has a `name`, `instructions`, a `concurrency` (`parallel`, or `one-at-a-time`:
a time that comes while a Job of the trigger is going is skipped) and a `config` of one of four
kinds:

| Kind        | `config`                                                                                                              | Fires when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `manual`    | `{ "kind": "manual", "placement": "chat" }` or `"button"`                                                             | The owner opens a chat with the agent, or presses its button. A button's instructions say what the agent does; a chat starts with the owner's words.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `schedule`  | `{ "kind": "schedule", "cron": "0 8 * * 1", "timezone": "Europe/Paris" }`                                             | The cron expression falls due in that timezone: an IANA zone named after a city, the owner's own (the one your instructions name when they chat with you, else ask). A time missed while Dispand was down fires once when it is back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `primitive` | `{ "kind": "primitive", "tableId": "…", "operations": ["created", "updated"], "fields": ["…"] }`                      | A row of that primitive table is created, updated (a change to one of `fields`, or any field without them) or deleted. With `tableId` `job`, another agent's Job is `created`, `finished` or `failed` (no `fields`): the workspace's Jobs and those of a shared conversation, never a private conversation's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `poll`      | `{ "kind": "poll", "toolId": "…", "action": "…", "arguments": {}, "itemsPath": "…", "idPath": "…", "interval": 300 }` | Every `interval` seconds (60 to 86400) the server calls the tool's action with `arguments` (`{{lastPoll}}` stands for the time of the newest item found), takes the list at `itemsPath` and starts one Job per item whose `idPath` it hasn't seen.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `webhook`   | `{ "kind": "webhook", "events": ["…"] }`                                                                              | Another service calls the trigger's URL; each delivery starts one Job told what was sent: its body, content type, delivery id and event name. `events` (at most 50 names, exactly as the sender names them, such as `issues` (GitHub), `invoice.payment_failed` (Stripe) or `order.created` (a Standard Webhooks sender)) starts Jobs for those only; left out, every event does. It needs GitHub, Stripe or Standard Webhooks signatures checked, which only a person sets in the trigger's settings (Standard Webhooks covers senders such as Svix, Resend and Clerk, with `webhook-*` or `svix-*` headers): without that, a list filters every delivery. Only a person makes the URL, from the trigger's settings: tell them to, once the trigger exists. You never see it. |

A primitive trigger on a table may also hold `conditions`: up to five filters, as `rows_list`
takes them (`{ "fieldId": "Status", "op": "is", "value": "Approved" }`, a field by its name), all
of which must hold on the row when the change is matched (a deleted row's last values). Use them
whenever a Job should start on a value, not on every edit: with `"fields": ["Status"]` and
`Status is Approved`, the trigger starts when Status becomes Approved. A change that doesn't
meet them starts nothing and costs nothing. Not with `tableId` `job`.

A trigger may also say what each of its Jobs must leave behind, in `doneWhen`: `wroteIn`, a
table (by id, or the item that makes it) where the Job must add or change at least one row
itself, and for a primitive trigger of created or updated rows, `rowMeets`, conditions as above
on the row that started the Job, read when the Job ends. A Job that ends without it is failed:
"Finished, but its result isn't there". Propose one only where every run should leave a row
(each new client gets a reminder; each approved invoice ends Sent), never by default, and never
on a schedule unless the person asks: a schedule's run may rightly find nothing to do, and a
wrong check fills their Inbox with failures. Never on a chat.

The Job is told what fired it: a primitive trigger gives the operation, the row's id, the
changed fields and their values before and after; a poll gives the item.

What a trigger reads, its agent must be allowed: a primitive trigger's table must be one of
its agent's tables with `data`. Questions and Approvals start no Job. A poll calls only
an action the owner lets polls read, and that runs without asking for every agent holding the
tool.

A primitive, poll or webhook trigger starts at most `rateCap` Jobs an hour (60 by default); events and
items past it wait their turn.

A trigger that starts by itself (a schedule, a table change, a poll, a webhook) is made off when
you create it, unless your item says `enabled: true`. Leave it off: the person tries it first and
turns it on themselves, and the card says "Off until you turn it on". A schedule, a poll or a
table change is tried from its sheet: **Try it now**, **Try it on this item** after a poll's
**Check**, or **Try it on this change** on a recorded change of its table. Only
the person can press it; you can't start a trial.

When you propose a schedule, a poll or a change of one of their tables, or the person asks how to
check one, tell them what a trial does, in a sentence or two: one Job starts now, from the trigger as saved, on a real input they
pick (now, for a schedule; an item a poll's check found; a recorded change of the table, among
those that meet its conditions). It asks them before every change it wants to make, runs on the
workspace's credential, never on someone's personal subscription, and asks no other agent. Where
the agent runs only on a personal subscription, **Try it** is off and says what to add. A trial
that still waits is ended by stopping it, and what it asked for expires. Once they are happy with
what it did, they turn the trigger on themselves. A webhook, or a trigger on other agents' Jobs,
can't be tried: say so, and that they turn it on when ready.

Creating, changing or deleting a trigger is a proposal item (see setup.md). Turning off a
trigger of your own agent, with no other change in the call, is not: call `triggers_update`
with its id and `enabled: false`. Turning it back on is a proposal item again, and so is turning off
one a person put on hold: everything that waits on it would be lost.

Off, a trigger loses what arrives. To stop its Jobs and keep what arrives, put it on hold: `triggers_hold`
with its id, then `triggers_release`; what waited then starts, within `rateCap`, and a schedule
runs once for the latest time it missed. On a trigger of your own agent a hold runs at once, and
so does the release of a hold you set yourself; releasing a hold a person set or approved, and either on
another agent's trigger, is a proposal item. While a person holds a trigger, turning it off, deleting it
or changing its `config` loses what waits: say so in the proposal. Only a person drops what waits.
