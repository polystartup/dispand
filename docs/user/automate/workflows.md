---
title: Workflows
description: Chain agent, data, condition and loop steps behind a button, a chat or a schedule. Build one in the editor, run it, and read its runs.
sidebar:
  order: 5
---

A workflow chains steps in a fixed order. It starts from a button, a chat or a schedule, then hands results from step to step: agents do the thinking, data steps read and write [table](../data/tables.md) rows, conditions branch and loops repeat.

Use a workflow when the order of the work is yours to decide. When one agent should decide what to do on its own, use a [trigger](triggers.md) on that agent instead: each fire gives the agent a [Job](jobs.md). Both are listed in **Your work**, and a workflow run opens on the same kind of page as a Job.

To find workflows, open the account menu, then **Workflows**. The page has two tabs: **Workflows**, the list, and **Runs**, the workspace's latest runs you may read, workflow runs and Jobs alike.

## Create a workflow

1. Open the account menu, then **Workflows**, and select **New workflow**.
2. Name it at the top of the editor ("Untitled workflow" until you do). While the name is empty, your other changes are saved under the last one.
3. Select the first card, the trigger, and choose its type under **Type**: **Button**, **Chat** or **Schedule**. With the keyboard, the arrow keys move between the types, and Space or Enter picks one. A new workflow starts with a **Start** button and no step.
4. Select the **+** under a card and pick a step type: **Agent**, **Data**, **Condition**, **For each** or **Wait**. Each new step opens its settings.
5. Fill in each step. A card that has a problem shows a count of issues, and the header says "{n} issues to fix before it can run".

The editor saves by itself, shortly after your last change. The header shows **Edited**, **Saving…**, **Saved** or **Couldn't save**. If you may not make a change, the editor says why above the workflow (for example "Only a manager can change this: it uses a table only managers can open."). There is no publish button: each saved change that alters the workflow makes a new version, shown as "Version {n}" in the list. A run keeps the version it started on.

If someone else, or a proposal you approve, changes the steps while you have the workflow open, your later edits are not saved over theirs. The header says "Not saved: this workflow changed elsewhere. Reload the page to edit its newest version." Reload the page, then make your edits again.

On a touch screen the editor keeps the steps at a readable size and leaves room between them for your finger: a workflow too big for the screen opens at its trigger, and you drag the canvas to reach the rest. On a phone, a step's settings are under the canvas: the page scrolls to them when you tap or add a step.

With the keyboard, press Tab to reach a step or a link. Enter or Space opens the step's settings, or selects the link: press Delete to remove it.

To remove a step, select it and choose **Delete step**: the steps before it connect to the steps after it, and a loop goes with the steps inside it. The menu in the editor's header (the three dots) has **Delete workflow**, after a confirmation. A workflow can't be deleted while one of its runs is going. Deleting it also removes its schedule and its widgets, and a button that starts it on a [page built by an agent](../data/pages.md) stops working. Its past runs stay listed under **Runs**.

## Triggers of a workflow

- **Button**: you give the button a name. It starts a run.
- **Chat**: you pick an agent and write the prompt ("What the agent should find out in the chat."). A person talks to the agent in a chat, and the later steps run on what it found out. A run started by a chat is a conversation, private to that person until they share it.
- **Schedule**: the same **Repeat**, **Timezone**, **Next runs**, **Off** and **Runs on** settings as an agent's Schedule trigger. See [Triggers](triggers.md#schedule). The panel says whose its runs are; **Make it mine** takes the schedule over, and a new **Runs on** choice takes effect when you choose **Apply**. When an agent proposes a workflow with a new schedule, its approval card shows **Runs on**: your subscription once you approve it, unless the proposal puts it on the workspace model key. A scheduled workflow never starts while one of its runs is still going: that time is recorded as "Skipped: a run was still going". When the schedule's owner, still in the workspace, can no longer open the workflow, or someone else made an agent of one of its steps private, it starts nothing, their Inbox says so and asks them to ask a manager (it names no agent, and nobody's private item, they can't open; to someone who holds Oversee, it names whose the workflow or agent is, and asks them to ask that person), and once they can open them again it runs once, for its latest missed time. A run started by hand is refused meanwhile, as before. A Private workflow whose owner left the workspace starts nothing until they are back: each of its times is recorded as refused, and nobody is told.

A workflow with a button or a chat has no **Start** button of its own in the editor. Once an edit is saved and no issue is left, a banner says "Workflow saved." and offers **Add to a page**. This puts a **Workflow form** widget on a [page](../data/pages.md): people start the run from there. You can also add the widget from a page, with **Add widget**, then **Workflow form**.

## Steps

### Agent

Choose the **Agent** (a [private agent](../agents/agents.md#private-agents) works only in a [Private workflow](../workspace/who-has-access.md#workflows) of its owner's) and write the **Prompt** (up to 100,000 characters). Type `{{` to pick a value from an earlier step in the list that opens. A value is written `{{key.field}}`, where `key` is the step's name in lowercase letters, digits and `_`. Renaming a step updates the references to it.

When a later prompt uses `{{step.name}}`, the agent of that step is asked to give a value called "name". These are its **Expected outputs**. A step may be asked for at most 100 values.

### Data

Pick the **Action** and the **Table**:

- **Create row**: pick the fields to set and where each value comes from. It gives `row_id`.
- **Update row**: also pick the **Row** to update, by its id. It gives `row_id`.
- **Find rows**: set filters under **Rows where** (up to 20) and **At most** (1 to 100 rows, default 20). Without a filter it takes every row, oldest first. It gives `count`, `row_id` (the first match) and `rows` (JSON).

A value comes from an earlier step or is typed in. When that step was skipped (it is on a branch the run didn't take), **Update row** leaves the field as it is and **Create row** leaves it empty. A workflow can't set a file field: "Files can't be set by a workflow yet". A step can set a field once: a workflow with a step setting one twice is not saved, and says "“{field}” is set twice". A data step runs inside Dispand and writes a row in one go, never part of one.

### Condition

Choose **If** a value from an earlier step, an **Operator** and what to **Compare with**. The operators are **is**, **is not**, **contains**, **doesn't contain**, **is empty**, **isn't empty**, **is greater than** and **is less than**. Text comparisons ignore case. The last two need numbers: anything else fails the run with "“{text}” is not a number."

A condition has a **Then** branch and an **Else** branch. Steps on **Then** run when it holds and steps on **Else** when it doesn't. Later steps can use `matched` ("true" or "false"). A step with several incoming links waits for all of them and runs once, if at least one of them was taken.

### For each

Choose the list under **For each item of**: it must be a JSON array from an earlier step. Set **At most**, a whole number from 1 to 100 (default 20). A longer list makes the loop fail before its first iteration ("The list has {n} items; this loop runs at most {max}."). The steps inside the loop run once per item, one after another. Inside it, `item`, `index` (from 1) and an object item's top-level fields are available. A field is available only if its name is letters, digits and `_`, not starting with a digit, at most 64 characters, and not `item` or `index`: a field such as `first-name` is not. After it, `count` and `results` are.

- Loops can't be nested.
- A link can't cross the edge of a loop.
- `results` is limited to 1,000,000 characters.

### Wait

A wait step holds the run, using no agent and no place on a harness, until what it waits for happens. Add it from a **+** with **Wait**, then pick **Wait for**:

- **A row added or changed**: pick the **Table** and the **Change** (**Added or changed**, **Added** or **Changed**). A row created or changed by anyone but the run itself counts if it has the values set under **Only rows where** (up to 20 filters; without one, any row counts). The table's changes must be events (**Changes to its rows are events**, in its menu).
- **A row to meet conditions**: pick the **Table**, the **Row** (by its id, typed in or from an earlier step) and at least one filter under **Until the row meets**. Without a row or a filter the workflow can't run.
- **A date and time**: under **Time**, choose **Set here** and pick the **Date and time**, in your time zone, or **From an earlier step**. A step's value must be a date and time with its offset, such as `2027-01-04T09:00:00+01:00`: anything else fails the run. It is at most 90 days away.

The first two have a **Deadline**, in hours or days, counted from when the step starts: 7 days by default, between 1 hour and 90 days. While it waits, the run shows **Waiting** and the step says what it waits for and until when. Whoever may stop the run can choose **Go on now** or **Change deadline** there, as on a [Job](jobs.md) that waits.

Like a condition, a wait step has a **Then** path, taken when what it waits for happens, and an **Else** path, shown as **Else, if the deadline passes**, taken when the deadline passes or someone chose **Go on now** without what it waits for happening. A wait for a time has only **Then**, also taken on **Go on now**: nothing failed, the run only stops waiting. A link already on its **Else** is flagged as an issue. Later steps can use `matched` ("true" or "false"), `outcome` (`met`, `deleted` for a row that was deleted, `timedOut`, `ended` after **Go on now**, `unmet` when it can no longer be met), and `row_id` and `values` (the row's values as JSON) of what met it. It reads the table as the run's data steps do. A run keeps the wait it started with, even if the workflow is edited meanwhile.

## Limits

| Limit                          | Value                           |
| ------------------------------ | ------------------------------- |
| Steps in a workflow            | 50                              |
| Links                          | 200                             |
| Prompt                         | 100,000 characters              |
| Loop                           | 1 to 100 iterations, default 20 |
| Find rows                      | 1 to 100 rows, default 20       |
| Filters in a data step         | 20                              |
| Values a step may be asked for | 100                             |

## Run a workflow and read its runs

Press the button on the page, send the first message in the chat, or wait for the schedule. Dispand checks the workflow first and refuses a run that has problems, such as an agent that no longer exists, a table that was deleted, or a reference to a step that doesn't run before.

**Runs**, under **Workflows**, lists the workspace's runs you may read, and each workflow's own **Runs** tab lists its. A run opens on the same page as a [Job](jobs.md): the status, the steps in order with their transcripts and outputs, spend, and **Stop** on a run that is yours. A run is yours when you started it; a scheduled run is the schedule's owner's: whoever added the schedule, until someone takes it over. A manager also gets **Stop** on the run of someone who left the workspace. A loop shows its iterations as "Iteration 2 of 5".

Each agent step counts against [budgets](budgets.md) and has its agent's limit per Job; the run has none of its own. A workflow run has no root cause, so [checkpoints](checkpoints.md) don't count it.

## Troubleshooting

| What you see                                             | What to do                                                                  |
| -------------------------------------------------------- | --------------------------------------------------------------------------- |
| "Choose an agent" on a step                              | Pick an agent in the step's panel.                                          |
| "This step's agent no longer exists"                     | Pick another agent.                                                         |
| "Choose a table" or "This step's table no longer exists" | Pick a table in the data step.                                              |
| "{reference}: “{step}” doesn't run before this step"     | Move the reference to a step that comes earlier in the chain.               |
| "{reference}: “{step}” is a button, it has no values"    | A button gives no values: use a step's output.                              |
| "Add a step inside this loop"                            | A loop needs at least one step in its body.                                 |
| "This link would make a loop"                            | Links can't go back to an earlier step.                                     |
| "A run of this workflow is still going."                 | Wait for the run to end, or stop it, then delete.                           |
| "Paused: ..." on a run                                   | A budget or limit per Job holds it. See [Budgets and spending](budgets.md). |
