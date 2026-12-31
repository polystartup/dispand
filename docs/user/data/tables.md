---
title: Tables
description: Store structured data your agents and people share. Create tables and fields, link rows, filter, sort and total the grid, and let a table start agents.
sidebar:
  order: 1
---

A table holds rows of the same shape, such as clients, refunds or leads. People edit tables in a grid. Agents read and write them when you give them the right. A change to a table can also start an agent (see [Triggers](../automate/triggers.md)).

Open the account menu, then **Data**: the **Tables** tab lists the tables. Every member of the workspace can create, edit and delete tables, fields and rows. A Read-only person opens the same list, and a table with a "Read-only" badge: they read its rows (**Open row** shows a long value in full) and open its files, and can't add, edit or delete anything. A table that comes from a plugin is the exception: it goes only when you remove its plugin (see [Plugins](../tools/plugins.md)).

A table can be **Managers only**. Then only the workspace's managers and the organization's owner find it, open it and get its files; for everyone else it is as if it weren't there. A link to one of its rows shows them no name. Only a manager can link to it, or change an agent, a trigger or a workflow that uses it: anyone else sees "Only a manager can change this: it uses a table only managers can open." The same goes for a skill of an agent that uses it.

An agent works on a Managers only table when a manager picked that table on the agent, and only for a manager: in a manager's conversation, on a button a manager pressed, or on a trigger a manager owns. **All tables** never includes it. For anyone else, the agent works on its other tables and doesn't find this one. Stem and connected AI apps never use such a table. A workflow's step on it runs only when the person whose run it is manages the workspace.

### Make a table Managers only

Only a manager or the owner sees this. Open the table: under its name, the **Managers only** switch reads "Only managers and the owner can open this table." Turning it on opens "Make “_table_” managers only?". It says what changes, and when an agent, a trigger, a workflow step, a page or a link field uses the table, it lists them under "These keep using it, and only managers can change them from now on:", one link each. Other people's private agents and private triggers aren't listed. Other people's Private workflows aren't either: the list ends with how many there are, such as "2 private workflows", with no link. If that list can't load, you see "Couldn't load what uses this table. Try again." and can't confirm: close the dialog and open it again. Select **Make managers only** to confirm or **Keep it open** to leave the table as it is. Afterwards the **Managers only** badge shows beside the table's name, in the Data list too, and the page says "_table_ is now managers only." Turning the switch off needs no confirmation: "_table_ is open to members again." If the change fails, the switch goes back and you see "Couldn't make _table_ managers only. Try again." Jobs already marked as managers' records stay so.

For a member or a Read-only person, the table leaves Data, search and the link pickers. A link to one of its rows shows **Hidden row**, with no name. A page that uses it says "This page uses a table only managers can open." A trigger or a workflow step that names it shows "A table only managers can open" in place of the table. A saved link, or a page they had open, says "This table doesn't exist or you can't open it." with a link to Data, the words of a deleted table.

On an agent's **Data access**, a manager sees such a table with its badge, only under **Only these tables**: "All tables leaves out tables only managers can open: add those by name." Choosing it adds "This agent reads _table_ only while it works for a manager." A member who opens the same agent sees only its other tables, and can't save it: "Only a manager can change this: it uses a table only managers can open." A Job that read it shows "Managers only: this Job read a table only managers can open." under its title, and only managers find it in Runs, search or by its link.

Once a Job or a workflow run has used a Managers only table, only managers can read it, and its questions and approvals go to managers. The same goes for the Jobs it starts, by asking another agent or by changing a row that a trigger watches. A conversation stays yours: if you share it, only managers can open it. Such a Job saves nothing in the workspace's or the agent's memory.

## Create a table

1. Open the account menu, then **Data**, then the **Tables** tab.
2. Click **New table**, type a **Table name** and click **Create**.

The table starts with one text field called Name. Names hold 1 to 100 characters. Two tables of the workspace cannot share a name, ignoring upper and lower case, unless one of them comes from a plugin. If the name is taken you see "A table is already called “Acme clients”." To rename a table, edit its name at the top of the table.

The list shows each table with its number of rows.

### Start from a file

To make a table from a spreadsheet, click **Import a file** next to **New table**, choose a CSV or Excel (`.xlsx`) file and click **Import as a new table**. The table is named after the file; change the name before importing if you want. If an Excel file has more than one sheet with values, choose the **Sheet**; the first is chosen already, and if it can't be imported the dialog says so. Each column of the file's first row becomes a text field, named after it (an empty name becomes "Column 3", a repeated one "Company 2"), and every other row becomes a row. The table opens once its rows are in, or nothing is made at all: a cell a text field can't hold (over 10,000 characters, or a character such as NUL) refuses the whole file, naming its column and row. Change a field's type afterwards, for example to Number: the cells it can't read are shown before anything changes. Only dates written like 2026-12-31 become a Date that way: for others, such as 31/12/2026, make the table with a Date field first and [import into it](#import-a-file), choosing how the dates are written. The same limits apply as for [an import into a table](#import-a-file).

## Fields

Click the plus button at the right end of the field headers, type a **Field name**, pick a **Type** and click **Add field**.

| Type | Holds | Notes |
| --- | --- | --- |
| **Text** | A short text | Up to 10,000 characters. |
| **Long text** | A long text | Up to 100,000 characters. |
| **Number** | A number | Decimals take a point or a comma. A number such as `1,234` is refused, because it can be read two ways: type `1234` or `1.234`. |
| **Checkbox** | Checked or not | |
| **Date** | A day | Stored as `YYYY-MM-DD`. |
| **URL** | A web address | Must start with `http://` or `https://`. Up to 2,000 characters. |
| **Files** | Up to 20 files | 10 MiB per file. See [Files](files.md). |
| **Single select** | One choice from a list | Enter the **Choices, one per line**. Up to 100 choices. |
| **Link to a row** | A row of a table | Pick the table in **Rows of**. |

A table has at most 200 fields. Field names are unique in their table, ignoring upper and lower case. The first field is the table's primary field: other tables show it to name a row.

Open a field's menu (the arrow next to its name) for these actions:

- **Rename**.
- **Change type**. The dialog counts how many values will be converted and how many cannot be and will be cleared. Values that fit the new type are converted, the others are cleared. On a large table the change takes a while: the table's rows can't be edited until it is done, and if it fails, nothing changes. Counting for the dialog doesn't hold up edits. When you change a **Files** field, the dialog also counts the files that will be deleted for good: at most their names stay, as text. You cannot change a field into a **Link to a row**: create a link field instead.
- **Edit choices**, for a **Single select**: rename, add and remove choices, then click **Save choices**. Rows keep a renamed choice. Rows that hold a removed choice lose that value. If someone added a choice while the dialog was open, nothing is saved and a message says so: open **Edit choices** again.
- **Move left** and **Move right**.
- **Delete field**. Its values are deleted from every row. A table keeps at least one field, so **Delete field** is off when only one is left. While a [trigger](../automate/triggers.md) that is on starts at a change to this field, you cannot delete it: the error names the trigger and its agent. Change what it watches or turn it off first.

A single select gets its choices when you create it, or from its values when you change another field into a **Single select** (each distinct value becomes a choice, up to 100). Change them later with **Edit choices** in the field's menu. An agent that has **Change tables and fields** can add and rename choices, but cannot remove one.

## Rows and the grid

The grid shows 100 rows at a time. Click **Load more** for the next ones.

- Click a cell to select it. Click it again, double-click it or press Enter or F2 to edit it. The keys that move between cells are in [Read a table](../workspace/read-a-table.md). Typing on a selected text, number or URL cell starts editing with that character. A click on a checkbox cell checks or unchecks it. Editing a **Files** cell opens its row. Backspace or Delete clears the selected cell, except a **Files** cell.
- While editing, Enter saves, Tab saves and moves to the next cell, Escape cancels. In a **Long text** cell, Enter starts a new line: press Cmd or Ctrl and Enter to save. A value that does not fit its field (a bad date, a number that is not a number) shows a message naming the field and is not saved: the cell stays open, wherever you click in the grid or on **Filter** and **Sort**, until you correct the value or press Escape.
- In a list of choices or rows, the up and down arrows, Home, End or a letter move to an option, and Enter or Space chooses it. Moving alone chooses nothing.
- **New row** opens a dialog. Fill at least one field and click **Create row**. The row exists only once you click it. You add files from the row afterwards, because files need an existing row.
- The expand button next to a row's checkbox opens the row in full, with its creation and update times and **Delete row**. Each field is saved when you leave it. Changes made by other people or agents show there as they happen, except in a field you have typed in and not saved yet.
- Tick the box of each row to delete (the box in the header ticks every loaded row), then click **Delete N rows** and confirm. This cannot be undone.

Edits show at once. If a save fails, the cell goes back to its previous value and you see "Could not save “Name”:" followed by the reason, where Name is the field. In a row opened in full, a text you typed stays in its box: leave the box again to retry.

Changes made by other people or agents reach the grid as they happen, except while a cell is selected: then the grid holds still. A row you edit keeps its place, even if it no longer matches the filter or the sort. Press Escape to leave the cell, and the grid catches up.

### Filter and sort

Use **Filter** and **Sort** above the grid.

- A filter is a field, a condition and a value. Add up to 20 filters; a row must match all of them. A filter whose value does not fit its field shows why under it and does not apply.
- Add up to 3 sorts, each **Ascending** or **Descending**. Without sort, rows show in the order they were added.
- Conditions depend on the field type: text, long text and URL fields offer **contains**, **doesn't contain**, **is**, **is not**, **is empty**, **is not empty**. Numbers offer `=`, `≠`, `<`, `≤`, `>`, `≥` and the empty checks. Dates offer **is**, **is before**, **is after** and the empty checks. Checkboxes offer **is checked** and **is not checked**. Single selects and links offer **is**, **is not** and the empty checks. Files fields offer only **is empty** and **is not empty**, and cannot be sorted.
- Empty values sort last.

The filter and the sort live in the address of the page, and nowhere else. Copy the address to share the same view. There are no saved views.

### Totals

Under the last row, each **Number** column has a cell that reads **Total**. Select it and pick **Sum**, **Average**, **Smallest** or **Largest**. Pick **None** to take the figure away. A Read-only person can total a table too.

- The figure covers every row that matches the filter, including the rows you haven't loaded yet. It changes with the filter, not with **Load more**.
- Sums are exact: no cent is lost to rounding. An average shows at most two more decimals than the values of the field have. Empty cells don't count, and a dash means that no row has a number.
- Your choice is kept for you in this browser, for this table and field. Other people don't see it.
- Your own edits change the figure at once. Changes by other people or agents reach it within about 10 seconds, while the tab is visible.
- If a figure can't be refreshed, the last one stays, with a line under the grid that says so, or says why when the figure can no longer be worked out.
- With the keyboard, press the down arrow from a number cell of the last row to reach its total, then Enter to open the menu. The left and right arrows go to the other totals, and the up arrow goes back to the rows.

A total that takes more than 5 seconds is refused with "Too many rows to total here. Filter the table to total fewer rows." It can happen on a table with a great many rows that hold long texts.

## Link tables together

A **Link to a row** field holds one row of a table, the same table included. The cell shows the primary field of the row it points to. When you edit the cell, the list offers the first 100 rows of that table.

- Deleting a row clears the links that point to it.
- You cannot delete a table while another table has a link field pointing at it. Delete that field first. The error names the field: "The field “Client” of the table “Orders” refers to this table: delete it first."
- A workflow that uses a table also blocks its deletion: "A workflow uses this table."
- So does a [trigger](../automate/triggers.md) that is on and watches the table: see [Delete a table](#delete-a-table).

## Events and parent

Open the table's menu (the three dots beside its name), then choose **Events and parent**.

- **Changes to its rows are events** makes the table primitive: each created, changed or deleted row is recorded and can start an agent's Job. Without it, a Table change trigger cannot watch this table. You cannot turn it off while a trigger that is on watches the table: the error names the trigger and its agent. Change what it watches or turn it off first.
- **Parent table** shows once the table is primitive. It links each row to a row of another table, through the table's link field to that table, or a new one named after it. Turn on **Every row belongs to one** to make the parent required: a new row without parent is refused, and you cannot delete a parent row that still has children ("2 rows of “Orders” belong to it: delete or move them first").

When you turn on a required parent, rows with no parent block the change: fill them first. While a field is the table's parent, you cannot delete it or change its type: change the parent first.

## Delete a table

In the table's menu, choose **Delete table**. The dialog warns: "Its fields, rows, files and memory are deleted too. This can't be undone." A file that a conversation also lists stays available there. Its [memory](../agents/memory.md) is everything people and agents recorded in its **Memory** tab, with its history. From then on, what still names it (a page, an earlier version of a workflow, a proposal) shows what it held only to managers, and a change that was waiting for a Table change trigger starts a Job only if the trigger's owner is a manager; only managers can read that Job.

You cannot delete a table while a [trigger](../automate/triggers.md) that is on watches it. The error names each trigger and its agent: "“Clients” is watched by the trigger On change (Clerk). Change what it watches or turn it off first." A trigger that is off blocks nothing.

## Agents and tables

An agent works on tables only when its settings say so (see [Create and edit agents](../agents/agents.md)):

- **Work on data**: its Jobs can read, total, add, change and delete rows, and [search the documents](files.md#agents-search-your-documents) kept in them. A total covers every row that matches, and can be split by a single select, a checkbox, a link to a row, a date or the time the row was created, by day, week (from Monday) or month. An agent gets at most 200 groups, those with the most rows, and doesn't see the names of linked rows in tables it can't read. Creation times follow the workspace's time zone, which is the **Budget time zone** in **Spending**, or UTC until a manager sets one.
- **Change tables and fields**: its Jobs can create tables, rename them, and add, change and order fields. Deleting a table or a field, or changing a field's type, needs a proposal that a person approves in the [Inbox](../inbox/inbox.md).

Both rights apply to the same tables: **All tables** or **Only these tables**, up to 100. Row writes and the other changes above do not ask for an approval: the right you gave is the permission.

Every table also has a **Memory** tab, which holds what agents learned about it (see [Memory](../agents/memory.md)).

## Triggers of a table

The **Triggers** tab, beside **Rows**, lists what a change to this table starts: every agent's **Table change** trigger that watches it, oldest first. Its name shows how many there are, for example **Triggers (3)**. Each line shows:

- the trigger's name, its agent, and **On** or **Off**;
- what it watches, in a sentence: "Starts a Job when a row of Orders is changed (a change to Status), but only if Status is Approved.";
- why it starts nothing now, when it is so: "Waiting for a budget", or "A condition no longer fits the table" with the reason;
- its last Job: when it started and how it ended (only a Job you may open). Without one, or when its last change started nothing because its agent may not or was refused, what that change did, for example "Last change: …, Skipped: the agent may not read this".

Select a line to open the trigger, as from its agent's **Triggers** tab. Select **New trigger**, pick the agent, then **Continue**: the trigger form opens on **Table change** with this table chosen (see [Triggers](../automate/triggers.md)). Only agents with **Work on data** on this table are offered; if none has it, the dialog says so.

A poll that writes into the table, or an agent that only has the table, is not listed: neither starts when a row changes. Workflows start only by hand or on a schedule, so none is listed either.

While the table's changes aren't events, the tab says "Changes to this table aren't events yet, so no trigger can start from them." and offers **Events and parent**, the same setting as in the table's menu (see [Events and parent](#events-and-parent)). **New trigger** shows once they are.

### Import a file

Press **Import a file** above the grid to add rows from a CSV or Excel (`.xlsx`) file, such as an export from Google Sheets or another tool.

1. Choose the file. In a CSV file, commas, semicolons and tabs are recognized, and so are files saved by older versions of Excel.
2. If an Excel file has more than one sheet with values, choose the **Sheet**. The first is chosen already, and empty sheets are left out. If the first can't be imported (only a title on it, or too many rows or columns), the dialog says so: choose another.
3. For each column of the file, choose the field it fills, or **Leave out**. Columns named like a field are matched already. A files field or a link to a row can't be filled from a file, and a single select takes only the labels of its existing choices.
4. For a date field, say whether the file writes dates **Day first** (31/12/2026) or **Month first** (12/31/2026). A two-digit year is read as spreadsheets read it: 00 to 29 in the 2000s, 30 to 99 in the 1900s. For an Excel file this is **Dates written as text**: a cell Excel stores as a date comes in as that date, whatever you choose. For a number field of a CSV file, say whether the file writes **Dot for decimals** (1,234.5) or **Comma for decimals** (1.234,5): `1,200` is twelve hundred in the first and one point two in the second, so it is never guessed. Both follow your language at first. An Excel file's numbers come in as Excel stores them; a number Excel keeps as text, such as `1.200`, can't be read when it could mean either.
5. Read what will happen: how many rows will be added, and per column how many cells can't be read or are empty formulas. Those cells are left empty.
6. Press **Import**. Every row is added at once, or none if something fails.

A file downloaded from Dispand imports back as it was: the apostrophe its download puts in front of `=`, `+`, `-` or `@` is taken away.

If triggers start on new rows of this table, the dialog names them, and **Don't start Jobs for these rows** is ticked: imported rows then start no Job. Untick it to let each row start its Jobs, like a row added by hand.

From an Excel file:

- The first row of the sheet with a value is the header, and blank rows are skipped. Hidden rows and columns come in too, and a merged cell gives its value to its first cell only.
- A formula comes in as the value Excel last saved, never as the formula. A formula with no saved value, as some tools write them, is an empty formula: its cell stays empty, and the dialog says how many each column has. So does a cell that shows an error, such as `#DIV/0!`, without being counted.
- A date with a time comes in as the date in a Date field, and with its time in a text field (2026-01-08 14:30). A time alone comes in as 14:30, and a duration as its total hours and minutes, such as 30:00: a Date field takes neither.
- Macros are never run or kept, and links to other files are never followed.
- A workbook protected by a password, an old `.xls` file and a workbook too large to read are refused, with what to do instead. So is a workbook that has a chart on a sheet of its own: move the chart into a worksheet.
- When the server is too busy to read a workbook within a minute, the import says so: try again in a moment.

An import takes at most 5,000 rows, in a file of 10 MiB at most. A CSV file whose rows hold more cells than its header has columns is refused: check its separator and quotes. A table whose rows must each have a parent can't be imported into yet. Each import leaves one row in the Audit, with the table and the counts.

An agent that works on a table's data imports a CSV or Excel file the same way, with its `rows_import_file` tool: a file in a Files cell of a table it works on, or one a tool gave its Job. Its Jobs start no other Job unless it asks to. A steered Job asks your approval first, as for any other change.

### Download as CSV or Excel

Press **Download** above the grid and pick **CSV (.csv)** or **Excel (.xlsx)** to save the rows the current filter and sort show, with every field. Rows the grid hasn't loaded yet are included. While the file is prepared the button is disabled.

- Choices are written by their label, links to a row by that row's first field, and files by their name, joined by commas (the files themselves stay in Dispand).
- **CSV**: a value that starts with `=`, `+`, `-` or `@` is written with an apostrophe in front, so a spreadsheet shows it as text instead of running it as a formula. Numbers are written as they are.
- **Excel**: one sheet named after the table (cut to 31 characters, with `[ ] : * ? / \` replaced by `-`), a bold header row that stays at the top when you scroll, numbers as numbers, dates as dates (`yyyy-mm-dd`) and checkboxes as TRUE or FALSE. Text is always text, whatever it starts with: the file holds no formulas.
- The file holds at most 100,500 rows. Past that, filter the table and download it in parts.
- Rows added, changed or deleted by someone else while the file is prepared can be missing or written twice. Download again once the table is quiet.

[Pages](pages.md) can show and change tables too, within the powers a person approved.

## Not available

- An import takes one sheet at a time, not `.xls` or OpenDocument files. It adds rows; it doesn't update rows that exist.
- There are no saved views.

## Limits

| What | Limit |
| --- | --- |
| Table and field names | 1 to 100 characters |
| Fields per table | 200 |
| Choices per single select | 100 |
| Text, long text, URL | 10,000, 100,000, 2,000 characters |
| Files per cell, size per file | 20, 10 MiB |
| Filters, sorts | 20, 3 |
| Rows shown per page in the grid | 100 |
| Rows in a CSV or Excel download | 100,500 |
| Rows and size of an import | 5,000, 10 MiB |
| Time a total may take | 5 seconds |
| Groups in a total an agent or a page asks for | 200 |
| Tables an agent may be limited to | 100 |

See [Limits and defaults](../reference/limits.md) for all limits.
