---
title: Data retention
description: Set how long deleted people, Audit records and the content of runs, row changes and polls are kept. Organization owner only.
sidebar:
  order: 4
---

Data retention sets how long Dispand keeps three kinds of data before removing them for good. It applies to the whole organization, so it covers every workspace in it. Only the organization owner can see and change it: managers, members and agents can't, and agents can't change it even through a proposal.

## Change the periods

1. Open the account menu, then **People**.
2. Scroll to **Data retention**, the last section of the page.
3. Set the three numbers (whole days, from 1 to 3,650).
4. Choose **Save**.

If a value is outside the range, the form says "A whole number of days from 1 to 3,650".

| Setting | Default | What it controls |
| --- | --- | --- |
| **Permanently delete users and their data** ... **days after deletion** | 90 | How long a deleted person can still be restored before the account and its data are purged. |
| **Prune audit records older than** ... **days** | 730 | How long [Audit](audit.md) rows are kept. Spending records (each model call and the budget periods that ended) are kept as long. |
| **Remove run transcripts, row change values and polled items older than** ... **days** | 90 | How long the content of ended runs, of row changes and of polled items is kept. |

Saving records "Data retention changed" in the Audit of every workspace of the organization.

## When removal runs

- Deleted people are purged once a day, at 03:00 on the server's clock, once their period has passed.
- Audit rows and spending records older than their period are pruned every hour.
- Content older than its period is removed every hour.

A change applies at the next run of each: shortening the Audit or content period removes the older data within the hour, and shortening the deleted-people period purges at the next nightly run. None of it can be undone.

:::danger[Shortening a period deletes data]
Shorter Audit and content periods delete existing Audit rows, spending records and transcripts for good at the next hourly sweep. There is no way to restore them.
:::

## What content removal takes and keeps

Content is what people, agents, tools and data said. A record is what happened. Removal takes the content and keeps the record.

Removed after the content period:

- Messages, questions and answers, tool calls and artifacts of ended runs. The exception is a checkpoint still waiting for an answer: it stays open, and its answer is saved without words.
- The values a row change carried.
- What a poll found.
- Cases: a case keeps a copy of its Job's input until its Job's content would be removed.
- Files a run's messages carried that no table kept: they go at the next file sweep once those messages are emptied.

Kept:

- Each run's status, times, who or what started it and its token counts, for 730 days, or as long as the Audit keeps rows when you keep those longer. Lowering the Audit period below 730 days doesn't shorten these run records.
- Each row change and each polled item as a record. A polled item stays seen, so its poll never starts a Job for it again.
- Table rows and memory: they are your data, not run content.
- Files a table keeps, and the text Dispand read in them for search (see [Files](../data/files.md#agents-search-your-documents)). The text is kept as long as its file, and removed with it.

A run whose content was removed still appears in its page, **Your work** and Audit, with a note that retention removed its content. You can't continue its chat or send it a message. A row change or polled item whose Job hasn't started yet keeps its values until the Job starts.

Retention doesn't reach a backup, which keeps what it held when it was taken, or a runner's machine, where each conversation's files and its CLI's transcripts are kept. A runner has a cleanup of its own, set on the machine: it removes the run folders nobody used for a number of days. It is off until [`keepRunsDays`](../runners/config.md#keeprunsdays) is set in the runner's `config.json`.

:::hosted
app.dispand.com is backed up every night, and each backup is scheduled for automatic deletion 31 days after it is made, so data removed here can stay in a backup until then. See [The hosted service](../reference/hosted-service.md).
:::

## Deleted people

A person you delete stays restorable for the first period. Their deletion date plus the period is shown as "Deleted for good on ..." in **Deleted people**. See [People and roles](people.md#delete-and-restore-people).
