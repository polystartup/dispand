---
title: Files
description: Attach files to chats and table rows, what agents do with them, the size and count limits, and the files quota the organization owner sets.
sidebar:
  order: 2
---

Files enter Dispand in three ways: you attach them to a chat message, you upload them into a **Files** field of a table row, or an agent's tool returns them (a screenshot, a generated document). This page gives what each way accepts and what happens to the files.

## Attach a file to a chat

In the message box, click the paperclip (its tooltip reads **Attach a file**), or drag files onto it, then send the message. The files go to the agent with your message. See [Chat with agents](../agents/chats.md#attach-files).

- A message takes at most 20 files, 10 MiB each.
- PNG, JPEG, GIF and WebP images show a thumbnail in the conversation: click it to see the image larger. Other files show their name: click it to download the file.
- A file is kept as soon as you attach it, before you send the message, and counts toward the files quota from then on. If you never send the message, Dispand removes the file after a day.

What the agent receives depends on its harness (see [Harnesses](../agents/harnesses.md)):

- **Cloud harness.** The agent reads images (up to 3.75 MB each), PDFs (up to 100 pages), text files, and Word (`.docx`) and Excel (`.xlsx`) files as text (each cut at 100,000 characters). Any other file, or an image or PDF past its limit, is passed as a line saying it could not be read. When the server is so busy that it can't count a PDF's pages within a minute, the agent is told to try again in a moment, and the PDF is read again the next time. See [Word and Excel files](#word-and-excel-files). For one model call, files are limited to 16 MiB in all and text to 300,000 characters: the newest messages' files are read first. A PDF is not sent to an OpenAI-compatible server, which may not take one.
- **Claude Code or Codex on a runner.** The runner downloads each file into the run folder of the conversation, under `.dispand/attachments/`, read-only, and the message tells the agent the paths and original names. For a Word or Excel file, an agent that has the `files_read` tool gets its text with it. The files stay with that run folder for later turns.

## Upload files into a table

Files go into a row that exists: the **New row** dialog says "Files are added from the row once it exists." See [Tables](tables.md).

1. Open the row with the expand button next to its checkbox, or edit a **Files** cell in the grid, which opens its row.
2. Under the field, click **Add files**, or drop files on the area that says "or drop them here (10 MiB each)".

A cell holds at most 20 files. Remove a file with the cross beside it. In the grid, a **Files** cell shows image thumbnails and the names of other files.

Deleting a row, a field or a table deletes its files, except those a conversation still holds, such as a file you sent in a chat that an agent then put in the table: those still open there. Changing a **Files** field to another type deletes its files the same way. Dispand checks for unused files every hour and removes them from the disk once they are more than an hour old.

## Files returned by tools

When a tool of an agent returns images, audio or other files, Dispand keeps them as attachments of that Job and tells the agent their ids. An agent can then put them in a **Files** cell of a table it can change.

- A tool result keeps at most 20 files of 10 MiB each. Past that, none of the result's files are kept and the agent is told why.
- Files of a Job that no table and no message took are removed one to two hours after the Job ends.

## Files agents read

An agent reads a file with its `files_read` tool. On a cloud harness it reads it as it reads a file you attach to a chat: images, PDFs, text files, and Word and Excel files as text, within the same limits (see [Attach a file to a chat](#attach-a-file-to-a-chat)). On Claude Code or Codex, the runner copies the file into the conversation's run folder, under `.dispand/attachments/`, read-only, and the agent is told its path, with the text of a Word or Excel file; the runner needs version 58 of the runner protocol or newer, and an older one tells the agent to ask for an update. It reads:

- a file in a **Files** cell of a table it works on, when its agent has **Work on data** on that table;
- a file one of its tools returned to the same Job, such as a mail's attachment;
- a file attached to a message of the same conversation.

Any other file, of another Job, of a table outside its agent's or of a private conversation, is answered as a file that does not exist. On a cloud harness, Dispand checks again at each model call that the agent may still read the file: once its agent loses the table, or the file is removed, the agent is told the file is no longer available. On Claude Code or Codex, Dispand checks when the runner fetches the file; the copy then stays in the run folder for the rest of the conversation, as the files you attach do. The Audit records each read with the file's id and size, never its name or content.

Stem doesn't have the tool, so neither has an AI app connected to the workspace.

## Agents search your documents

Ask an agent that works on a table of documents, such as "which contracts renew before March?" or "find the last quote we sent Acme". It searches the documents kept in the **Files** fields of its tables by their words with its `files_search` tool, opens those it needs with `files_read`, then answers. There is no search box for people.

An agent has the tool when it has **Work on data**, and finds only files that a row of one of its tables holds at that moment. A search gives it at most 20 files, best match first, each with its name, its row and up to three short passages. On a cloud harness, the conversation shows the words of each search. The Audit records the table, if the agent named one, and how many files were found, never the words. Stem doesn't have the tool, so neither has an AI app connected to the workspace.

An agent can put a phrase in quotes to find its words in that order, and `-` before a word to leave out documents that hold it. Both work best on words that matter: a phrase far into a long document can be missed, and a common word such as "will" or "son" may not be left out.

- **What is read.** Text files (UTF-8 or Windows-1252), PDFs that hold text, and Word (`.docx`) and Excel (`.xlsx`, `.xlsm`) files, as [Word and Excel files](#word-and-excel-files) says. Dispand tells what a file is by its content, never by its name.
- **What is not.** Images, scans without a text layer, files protected by a password, old Office formats and every other format. A file attached to a chat, or that a tool returned to a Job, is not read until a table keeps it.
- **How soon.** A new file is read within a minute or two. While files of its tables still wait to be read, a search tells the agent so. Dispand reads at most four files every 15 seconds for the whole install, the oldest first, so files already stored when you upgrade, or many files added at once, can take hours.
- **How much.** The first 200,000 characters of a file, and the first 300 pages of a PDF. Reading one PDF may take 20 seconds of processor time; one past that isn't searched. When the server is so busy that a file isn't read within a minute, a later pass reads it again, three times at most until the server restarts.
- **Languages.** English and French words match their plural and other forms. Words of other languages match only as they are written. Accents and capitals don't matter.

The text is removed with its file. See [Data retention](../workspace/retention.md#what-content-removal-takes-and-keeps).

## Word and Excel files

An agent gets the text of a Word or Excel file, on every harness:

- **Word (`.docx`).** The paragraphs, one per line, and the tables, a line per row with tabs between the cells. The text is the document as it reads now: comments, deleted text of tracked changes, images, headers, footers and footnotes are left out, and nothing in the text says so.
- **Excel (`.xlsx`, and `.xlsm` without its macros).** Each sheet in turn: a line "Sheet: " and its name, then a line per row with tabs between the cells. A date reads as `yyyy-mm-dd`, followed by its time of day when it has one other than midnight (`2026-01-08 09:30`). A cell formatted as a time reads as `hh:mm`, or `hh:mm:ss` when its format shows seconds, and one formatted as a duration as its total hours and minutes (`38:30`), with its seconds when its format shows them and there are some. A number reads as it is stored, not as it is formatted. A formula reads as the value saved with it, and as nothing when none is. Links to other workbooks are not followed.

The text is cut at 100,000 characters, with a line saying how much more there is. Reading one file may take 20 seconds of processor time, 512 MB of memory and give 8 MB of text at most. Time the server spends on other work doesn't count. Dispand reads two files at once; the others wait their turn.

When a file is protected by a password, damaged or past those limits, the agent is told so instead of its text. A file past the limits is tried again the next time the agent needs it. When the server is so busy that a file isn't read within a minute, the agent is told to try again in a moment, and the file is read again the next time; a table's search reads it again on a later pass. A workbook that has a chart on a sheet of its own can't be read either: move the chart into a worksheet. Old formats (`.doc`, `.xls`), OpenDocument (`.odt`, `.ods`) and PowerPoint are not read: save the file as `.docx`, `.xlsx` or PDF first.

## Files agents hand over

An agent hands you a file it made with its `files_save` tool: a file with a name and text it wrote (CSV, Markdown, HTML, JSON, plain text), or a file its Job already holds, such as a mail's attachment a tool returned to it. The file shows as a card in the conversation, with its name, its size and **Download**, and in the **Files** list on the Job's page. The browser always saves the file: Dispand never opens it, even an HTML file.

- Whoever can read the conversation can download the file. A file made in your private conversation stays yours until you share the conversation.
- The file counts in the Job's limits (100 files and 200 MiB a Job, 10 MiB a file) and in the organization's.
- It stays as long as the conversation's content, unless a table takes it: the agent can also put its attachment id in a **Files** cell.
- Agents on Claude Code or Codex can also hand over a file they made in their run folder, such as a PDF, by its path there. The runner sends only a regular file inside that folder, never through a link, at most 10 MiB, and none in a CLI's settings (`.claude`, `.codex`, `.mcp.json`); it needs version 59 of the runner protocol or newer, and an older one tells the agent to ask for an update.

Stem doesn't have the tool, so neither has an AI app connected to the workspace.

When a conversation's content passes the organization's content retention, its messages lose their files too, except the files a table took. See [Data retention](../workspace/retention.md).

## Where you open files

PNG, JPEG, GIF and WebP images show in the app. Any other file, SVG included, downloads when you open it. Dispand tells an image by the file's first bytes, never by its name.

Every member of the workspace, and every Read-only person, can open the files of its tables, except those of a **Managers only** table, which only managers open (see [Tables](tables.md)). In a conversation shared with you, you can open only the files a person attached to a message.

## Limits

| What | Limit |
| --- | --- |
| Size of one file | 10 MiB |
| Files in one chat message | 20 |
| Files in one **Files** cell | 20 |
| Files in one tool result | 20 |
| Files one Job keeps, in all | 100 files and 200 MiB |
| Files of the organization, in all | The files quota: see [Set the files quota](#set-the-files-quota) |

Every other limit is in [Limits and defaults](../reference/limits.md).

Errors you may meet. In a chat, a file that can't be kept also shows "Upload failed".

- "Files are at most 10 MiB." Attach a smaller file.
- "A message takes at most 20 files." Send the files in several messages.
- "A cell holds at most 20 files." Remove files from the cell first.
- "These files can't be sent: with them, this conversation would keep more than 100 files or 200 MiB, the most a Job keeps." Start a new conversation.
- "This file can't be kept: with it, Dispand's files would pass `<n>` MiB, the most this install keeps (a setting of its owner)." The organization's files quota is full: free space or ask the organization owner to raise the quota.
- "An attached file is no longer available: attach it again."

## Set the files quota

The organization owner sets the files quota.

:::self-hosted
The quota is 10 GiB until the owner changes it. It can be set from 1 MiB to 1 TiB.
:::

1. Open the account menu, then **Harnesses**, then the **Harnesses** tab. The **Files** section shows once the workspace has at least one harness.
2. Under **Keep at most**, enter a whole number of MiB of files.
3. Click **Save**.

Anyone else who saves gets an error: "Only the owner can do this." for a manager, "Only a manager of this workspace can do this." for a member.

The quota counts every file of every workspace of the organization: chat attachments, table files and tool results. A lower quota never deletes files already kept: it only refuses new files that would pass it. A tool result that would pass it is refused whole.

:::self-hosted
The quota protects the disk of your install. The bytes are stored in the directory named by `DISPAND_FILES_DIR` (`/data/files` in the Docker Compose setup, the `dispand-files` volume). Back it up with the database: see [Back up and restore](../self-hosting/backup.md). Your reverse proxy must accept request bodies of at least 11 MiB for uploads, and about 268 MiB on `/mcp/job/files`, where a runner sends the files its tools return: see [HTTPS and reverse proxy](../self-hosting/reverse-proxy.md). A proxy that does not answers 413.
:::
