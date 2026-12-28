---
title: Pages
description: Small tools agents build for your workspace, approved by a person before anyone opens them, plus your own pages of widgets. Powers, versions and limits.
sidebar:
  order: 3
---

A page is a small tool your team opens from the sidebar: a refund tracker, a checklist, a form that fills a table. There are two kinds:

- **Built pages** are made by an agent as one HTML document. A person approves it, then everyone in the workspace can open it. The list of pages labels them "Built by" and the agent's name, then "Everyone in this workspace".
- **Widget pages** are your own pages, made of widgets you add yourself. They are labelled "Widgets · Only you".

Open the account menu, then **Pages**. Pinned pages also show in the sidebar.

## Ask an agent for a page

Only an agent with **Change tables and fields**, such as Stem, builds pages (see [Create and edit agents](../agents/agents.md)).

1. In **Pages**, click **Ask an agent for a page**. It opens a new conversation with Stem, with "Build a page that " in the message box for you to finish.
2. Describe the tool. The agent shows you a preview in the conversation and refines it with you.
3. When it is right, the agent proposes the page. An Approval card in the conversation and in the [Inbox](../inbox/inbox.md) shows the page ("New page: Refund tracker") and what it can do.
4. Click **Try the page** to use it with example data. **Show code** shows its code. Then approve it, or decline.

Once approved, the card says "Refund tracker is ready" with **Open page**. The page is pinned in the sidebar of the person who approved it. Other people pin it with **Pin** in the list of pages.

:::caution[No second confirmation]
Anyone in the workspace can open an approved page and do everything it was approved to do, without being asked again. The card says so: "Anyone in this workspace can open this page and do all of this. It won't ask again." For a page with [manager rights](#pages-with-manager-rights), each person does what their own rights allow: "Anyone in this workspace can open this page and do all of this that their own rights allow. It won't ask again." Read the list of powers before you approve.
:::

### What a page can do

A page is approved with a list of powers. A page has only the powers on the card, and nothing else. Each power on tables names its tables, or covers every table in the workspace, tables made later included. Start agents and Start workflows always name each button or workflow.

| Power           | What it allows                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Read            | Read the rows of the tables                                                                                              |
| Add rows        | Create rows in the tables                                                                                                |
| Change rows     | Change values of rows in the tables                                                                                      |
| Delete rows     | Delete rows in the tables                                                                                                |
| Change tables   | Rename the tables, add, change, retype and delete their fields                                                           |
| Delete tables   | Delete the tables with all their rows and their memory                                                                   |
| Create tables   | Make new tables                                                                                                          |
| Start agents    | Press named buttons of agents, but no [private trigger](../automate/triggers.md#private-triggers). "This can cost money" |
| Start workflows | Start named workflows. "This can cost money"                                                                             |
| Turn triggers on and off | Turn named triggers on and off, or every trigger of named agents, only when you click or press a key in the page. "Turn on and off, on your click in the page: Daily report of Order drafter, every trigger of Mail sorter. Turning on can cost money" |
| Ask for approval | Ask named people to approve a change of rows, only when you click or press a key in the page. "Ask Ben Ruiz to approve, on your click in the page: change rows in Expenses. Whoever approves makes the change with their own rights" |
| See Jobs | List the workspace's Jobs: their agent, status, what started them, when, and how many Questions and Approvals wait. "See the workspace's Jobs and how they go, never a conversation's" |
| See spending | Read what the workspace spent this month, in total against its budget and by agent. "See what the workspace spent this month, by agent, your private agents in one unnamed line" |
| Stop your Jobs | Stop a Job you started yourself, only when you click or press a key in the page. "Stop Jobs you started yourself, on your click in the page" |
| Set budgets and limits per Job | Manager rights: read and set the workspace's [budget, limit per Job and time zone](../automate/budgets.md), and the budgets and limits per Job of its agents (never a private one's, Stem's, a plugin's or a trigger's), only when you click or press a key in the page. It never reads what anything spent, and a setting changed in Dispand since the page read it is never written over. "Read and set the workspace's budget, limit per Job and time zone, and its agents' budgets and limits per Job, on your click in the page" |
| Set model prices | Manager rights: read and set the [prices](../automate/budgets.md) of the models of the workspace's cloud harnesses, only when you click or press a key in the page. It never reads a model only a private agent picks (unless a manager priced it) or a harness's address, and a price changed in Dispand, or a harness pointed elsewhere, since the page read it is never written over. "Read and set the prices of the models of the workspace's cloud harnesses, on your click in the page" |
| Remove people | Manager rights: list the workspace's people by name and role, never an email, and remove one from the workspace as [People](../workspace/people.md) does, only when you click or press a key in the page. Their access, teams, subscriptions and tokens there end. "Remove people from this workspace, on your click in the page" |
| Change teams | Manager rights: list the workspace's [teams](../workspace/people.md#teams) and people by name, never an email, and make, rename, change and delete teams, only when you click or press a key in the page. "Change workspace teams, on your click in the page" |
| Stop anyone's Jobs | Manager rights: stop any of the workspace's Jobs but a conversation's, only when you click or press a key in the page. "Stop anyone's Jobs, on your click in the page" |
| Read the Audit | Manager rights: read the workspace's [Audit](../workspace/audit.md) as a manager does, never people's sign-ins, sign-outs and password or two-factor changes. "Read the Audit, never people's sign-ins and password changes" |
| Delete agents | Manager rights: delete the workspace's [agents](../agents/agents.md#delete-an-agent), never a private one, Stem or a plugin's, only when you click or press a key in the page. Its triggers go with it, other people's private triggers included, its Jobs still going stop, and its memory and everyone's private memory with it are erased for good; its past Jobs stay. "Delete the workspace's agents with their triggers, everyone's private triggers and private memory with them included, and stop their Jobs, on your click in the page" |
| Change agents | Manager rights: read the workspace's agents with their instructions, make new ones (with no table, tool or skill until someone gives them some in Dispand) and change their names, models and instructions, only when you click or press a key in the page. A change saved in Dispand since the page read the agent is never written over, and an agent that picks its model by tags has its model changed in Dispand only. The approval card says the page can rewrite agents' instructions, which everyone in the workspace reads, and warns in red when the same page also reads the Audit. "Read the workspace's agents with their instructions; make agents with no table, tool or skill, and change agents' names, models and instructions, on your click in the page" |

See Jobs never gives a page a chat, a Job a chat consulted, or a Job of a [private agent](../agents/agents.md#private-agents) or [private trigger](../automate/triggers.md#private-triggers), the opener's own included, nor a Job that used a table only managers open, even to a manager. It never gives what a Job was told, what it answered or why it failed: open the Job in Dispand for that. A Read-only person gets nothing from it.

See spending shows what a member sees: your own [private agents](../agents/agents.md#private-agents)' work as one line with no name, and another person's only in the month's total, even when a manager opens the page. It shows nothing by person.

Stop your Jobs never stops another person's Job or a conversation's, even when a manager has the page open. A page can't stop anything by itself: only in the few seconds after you click or press a key in it, at most 10 times. Otherwise it is told "This needs a click on the page". A click within a few seconds of one elsewhere in Dispand (its menus, its bar) counts as that one, so the page asks you to wait a few seconds and click again.

Turn triggers on and off only reaches the workspace's triggers: never a [private trigger](../automate/triggers.md#private-triggers) or a private agent's, the opener's own included. The page turns one on or off as you would on the trigger itself, with the same checks: turning one on that can't run is refused with the same words. It changes nothing else of it, and never a trigger that uses a table only managers open, even when a manager has the page open. A trigger with work waiting on it, one on hold, or one whose owner left is refused, so nothing waiting is dropped and nobody takes a trigger over by a click: change it on the trigger itself. Like Stop your Jobs, it needs your click in the page. The [Audit](../workspace/audit.md) shows who turned it on or off, and from which page.

### Pages that ask for approval

A page with Ask for approval asks one of the people its card names to approve a change of rows: setting an expense to Approved, for one. The page needs no right of its own for that change, and the person who asks never gets it. The request waits in the Inbox of the person asked, page open or not ([A page's request](../inbox/inbox.md#a-pages-request)), and they get a [notification](../inbox/notifications.md) if they chose to. When they approve, Dispand makes the change with their rights, read then; when they decline, it makes the change the page gave for a no, if any, or nothing. One answer settles it. A person who can't make the change themselves can't approve it: they can still decline. A read-only person is never asked.

A request deletes at most 10 rows. A person has at most 10 requests waiting on a page, and a page 50. If the person asked leaves the workspace or becomes read-only, the request can't be answered any more, and the page can say so. The person who asked can withdraw one that waits from the page, and a new version of the page withdraws them all: "The page changed since it asked. Ask again from the page." The [Audit](../workspace/audit.md) shows who asked whom, from which page, and who made the change.

### Pages with manager rights

A power marked "Uses manager rights" on the card, such as Stop anyone's Jobs, acts with the rights of a person who manages the workspace. Only someone who manages the workspace can approve such a page or bring back a version of it, and its manager parts work only for people who manage the workspace when they use it: for everyone else, they're refused and the page shows nothing of them. A manager who opens such a page sees "This page uses your manager rights." above it. Every other power works with the rights of the person who opens the page, within what the card names: a table only managers open is read or changed only when someone who manages the workspace opens it, while the Jobs, spending and triggers a page sees or changes stay those a member reaches, even for a manager.

A page that sees Jobs or spending, stops Jobs, turns triggers on and off or asks for approval runs closed: it can't open a link, write in your chat, hold another page or make a call of its own to another computer, so it can't send what it reads anywhere itself. What it writes in a table, if it may, goes where that table's rows go: to the agents its triggers start, for one.

Powers that can lose data (delete rows, change tables, delete tables) show first, in red, under "This page can destroy data" and "This can't be undone." The card also says which agents will start when the page changes rows they wait for, as in "Start Billing agent, when rows change in Refunds. This can cost money".

A page runs in a sandboxed frame with no session or storage of its own, and its forms never submit. Each call it makes goes through Dispand, which lets through only the powers of its approved version, with the rights of the person who has it open. Under **Try the page**, the card warns: "The agent wrote its code, which may send anything it holds outside Dispand." Agents a page starts work for the person who has it open, without that person's manager rights, and on that person's own [subscription](../runners/subscriptions.md) when they enrolled one for that agent's CLI and runner, as if they had started them by hand. Each change a page makes is recorded in the [Audit](../workspace/audit.md).

A page makes at most 60 calls a minute while it is open. Past it, further calls are refused until the minute passes.

If the card shows "This page can't be shown here. Decline, and ask for it to be proposed again.", the agent's code could not be read: decline.

## Change a page

Open the page's menu and click **Ask for a change**. It opens a new conversation, with the agent that built the page if it can still build pages, otherwise with Stem, and with "Change the page “Refund tracker”: " in the message box. The agent proposes a new version; a person approves it ("New version of the page Refund tracker"). The new version replaces the page for everyone, keeping its name and pins. The agent must declare all the powers again: a version has only the powers it declares.

If the page got a new version while a proposal waited, the proposal is not applied: the agent has to propose its change again on the current version.

People who have the page open see "A new version is ready" and click **Reload**.

## Versions

Page menu, **Versions**. Each version was approved by a person, and the list says who ("Approved by" and the person's name). The list keeps the last 20 and marks the one **In use**.

**Use this version** shows what that version can do, then puts it back for everyone: "It replaces the page for everyone. The rows in your tables stay as they are." It becomes a new version, approved by you. A version with manager rights only someone who manages the workspace can bring back: for others, the button is off and the dialog says why.

## Other actions

- On a phone, a built page shows its title in a line under the top bar, and its menu sits in the bar beside search.
- **Rename**, **Pin to sidebar** and **Unpin** are in the page menu. Pins are personal. A page title holds 1 to 100 characters.
- **Delete** removes the page and its versions for everyone: "The page and its versions are deleted. The rows in your tables stay." Any member can rename or delete a built page (a Read-only person opens built pages and can't rename, pin, restore or delete them; a change a page makes shows "You have read-only access, so you can't change this."), and the [Audit](../workspace/audit.md) records renaming, going back to a version and deletion.
- If a table the page uses is deleted, the page shows "This page uses a table that was deleted." Its content then shows only to the workspace's managers and the organization's owner, and only an agent working for one of them can read and fix it (not Stem). A page with an error shows "This page has an error and may not work." Both offer **Ask for a fix**, which opens a conversation as **Ask for a change** does, and, from the second version on, **Use the previous version**.

## Widget pages

A widget page is yours alone. Click **New widget page**, type its title and click **Create**: the page opens, pinned to your sidebar. Then click **Add widget**:

- **Workflow form**: a form that starts a workflow. It shows the last run ("Last run: done", "Last run: failed"). Under a button, a line says "Everyone in this workspace can read the run it starts.": the page is yours alone, but every member can read a run started by a button, as with any run outside a chat (see [Jobs](../automate/jobs.md)). A trigger's button says the same.
- **Grid**: the rows of a table as cards. Choose its fields (the first is the card's title) and an optional **Cover** (a **Files** field). It shows the first 100 rows.
- **Table**: the rows of a table as a table, with the fields you choose as columns and an optional **Sort by**. It shows 50 rows at a time, with **Load more**.
- **Number**: one figure worked out from the rows of a table. See [Number widgets](#number-widgets).
- **Chart**: the rows of a table, grouped and drawn as bars or a line. See [Chart widgets](#chart-widgets).
- A trigger's form: on a manual trigger of an agent (Chat or Button), click **Add to a page** to put its button or form on one of your pages, or on a new one named after it (see [Triggers](../automate/triggers.md)). If someone deletes the trigger, its form goes with it, on every page, and a built page's button for it stops working.

A Grid or Table widget shows up to 20 fields. **Open in Data** leads to the table (see [Tables](tables.md)). **Edit** lets you move, resize and remove widgets, and change a widget's settings; **Done** leaves edit mode. Deleting a widget page deletes its widgets: "The workflows and tables they show stay."

You need a workflow or a table first. Otherwise the picker says "Create a workflow first, in Settings → Workflows." or "Create a table first, in Data." Workflows are in the account menu, then **Workflows**; tables in the account menu, then **Data**, then the **Tables** tab.

### Number widgets

1. Under **Data** in the picker, choose **Number**, then a **Table**.
2. Add up to 20 **Filters** if you want only some of the rows. They work as in the table's own **Filter** and belong to the widget: changing the table's view doesn't change them. A filter without its value is left out. If a filter can't be used, such as one on a deleted field or a renamed choice, nothing is saved and the form says why: correct the filter or remove it.
3. Choose the **Measure**: **Number of rows**, or **Sum**, **Average**, **Smallest** or **Largest** with the number **Field** to use. A table with no number field only offers **Number of rows**.

The widget shows the figure, what it is ("Sum of Amount") and how many rows it covers ("of 12 rows"). It is named after your choices; rename it in **Edit**. **Open in Data** opens the table with the same filters.

- Sums are exact, and an average shows at most two more decimals than the values of the field have. Empty cells don't count: with no number at all, the figure is a dash and the widget says "No value".
- Changes to the table reach the figure within about 10 seconds, while the tab is visible.
- If the figure can't be refreshed, the last one stays, with a line that says so, or says why when the figure can no longer be worked out. The widget tries again when the table changes and when you come back to the tab.
- If there is no figure to show yet, the widget says why. Click **Try again** to ask for it again.
- A figure that takes more than 5 seconds is refused with "Too many rows to total here. Filter the table to total fewer rows." Add filters to the widget.
- If the measured field or a filter's field is deleted, the widget says which to change in its settings.

### Chart widgets

1. Under **Data** in the picker, choose **Chart**, then a **Table**, its **Filters** and the **Measure**, as for a Number widget.
2. Choose what to **Group by**: a **Single select**, **Checkbox**, **Link to a row** or **Date** field, or **Creation time**. Text, number, URL and file fields can't be grouped.
3. For a date or **Creation time**, choose **By**: **Day**, **Week** (from Monday) or **Month**.
4. Choose **Show as**: **Bars** or **Line**. A line needs a date or **Creation time**.

The widget is named after your choices, such as "Amount by Status". Each group has its own bar or point:

- Choices keep the order of the field, a checkbox reads **Not checked** then **Checked**, linked rows go from the largest figure to the smallest, and dates from the oldest. Rows with an empty cell form one group, **(empty)**, at the end.
- Between the first and the last date, a day, week or month without rows shows too. **Number of rows** and **Sum** give it 0. **Average**, **Smallest** and **Largest** have no figure for it: it has no bar, a line breaks there, and it reads "No value".
- In a line, the **(empty)** group is a separate point beside it.
- Point at a bar or tap it to read its group and figure under the chart. At rest, the largest one shows there. With the keyboard, press Tab to reach the chart, then the arrow keys, Home and End.
- **Show as table** replaces the chart with the same figures in a table. Your choice is kept in this browser for that widget.
- In a narrow widget, or with too many names to fit side by side, the bars of a field that isn't a date lie down, one per row, and scroll.
- Past 200 groups, days, weeks or months without rows included, the chart shows the 200 with the most rows and says "Showing the 200 largest groups".

A chart shows one measure of one table. Creation times follow the workspace's time zone, which is the **Budget time zone** in **Spending**, or UTC until a manager sets one. Refreshes, exact sums and the 5 second limit work as in a Number widget.

## Limits

| What                                   | Limit                      |
| -------------------------------------- | -------------------------- |
| Built pages per workspace              | 50                         |
| Widget pages per person in a workspace | 50                         |
| Versions kept per built page           | 20                         |
| Calls a page makes                     | 60 a minute                |
| Fields in a Grid or Table widget       | 20                         |
| Filters in a Number or Chart widget    | 20                         |
| Groups in a Chart widget               | The 200 with the most rows |
| Page title                             | 1 to 100 characters        |

Past 50 pages you get "At most 50 pages." Delete one first. Every other limit is in [Limits and defaults](../reference/limits.md).
