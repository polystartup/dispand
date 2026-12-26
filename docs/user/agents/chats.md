---
title: Chat with agents
description: Talk to any agent, attach files, dictate, listen to replies, use slash commands, quote messages, stop a turn, read cards, and reopen a finished chat.
sidebar:
  order: 4
---

Any member can chat with any agent of the workspace. Nothing to set up first: if an agent has no chat trigger that is on, Dispand makes one named **Chat** the first time someone opens its chat.

## Start a conversation

1. Choose **New conversation** in the sidebar. It opens a conversation with Stem.
2. To talk to another agent, choose the button by the message box that shows the agent, model and effort, and pick the agent in its **Agents** column. When that agent has more than one chat trigger, a list in the conversation header picks which one to use.
3. Type in the message box and press Enter. On a phone or a tablet, tap the send button (the arrow).

The harness, model and effort you pick there apply to this conversation only. A new conversation starts from the agent's defaults. When you pick another model or harness, Claude Code to Codex included, a line in the conversation says what it switched from and to ("Switched from opus to sonnet"). It stays there after you reload. Changing only the effort adds no line.

If a link names a chat trigger that is now off or deleted, or an agent that is gone, the page says **This chat is unavailable.** and, when the agent still exists, offers **Manage chat triggers**. See [Triggers](../automate/triggers.md).

Every conversation starts private. See [Private and shared conversations](conversations.md).

## The message box

- **Enter** sends. **Shift+Enter** makes a new line. On a phone or a tablet with no mouse or trackpad, the Return key makes a new line and the send button (the arrow) sends.
- The placeholder is **Message**. In a shared conversation it reads "Message · everyone in the workspace can read it". In a finished one that can't go on it reads "This conversation is over".
- When you can't send, the box says why, for example:
  - "Answer the question above to continue."
  - "Waiting for Alex to answer the question above."
  - "Only Alex can send messages in this conversation."
  - "The person who started this conversation has left, so it can't go on."
  - "The agent Mail triage was deleted, so this conversation can't go on."
- A message sent while Approvals wait answers them without approving any of them.

### Attach files

Click the paperclip by the message box (its tooltip reads **Attach a file**), or drag files into the message box. You can attach several at once. Before sending, remove one with the cross on it (**Remove this file**).

A message takes at most 20 files of 10 MiB each, and a conversation keeps at most 100 files and 200 MiB: when it is full, start a new one. What the agent receives, the other limits and the error messages are in [Files](../data/files.md#attach-a-file-to-a-chat).

### Slash commands

Type `/` at the start of a message to open the list of commands and skills. The list appears only in chats with an agent that has the **Change tables and fields** right, such as Stem. It lists the harness's own commands, on a CLI harness, and the skills installed in the workspace. On Codex only skills are listed, because Codex doesn't expose its built-in commands. Picking one puts it in the message box; nothing is sent until you send it.

### Dictate a message

Click the microphone by the message box (**Dictate**) and speak. Your words appear at the cursor in the message box as ordinary text, in the app's language, which you edit and send as if you had typed them. Saying "send" or "approve" only writes those words: dictation never sends, answers or approves anything. While it listens, a line under the message box says so and where your voice goes. Click the button again (**Stop dictation**) or press Esc to stop. Switching conversation, leaving the page or sending also stops it.

Your browser turns speech into text, not Dispand, which never receives the audio:

- Chrome on a computer and Firefox can do it on your device: your voice stays there. Chrome may first offer a one-time download (**Download to this device**), beside its online service.
- Elsewhere, your browser sends your voice to its maker's service (Google for Chrome, Microsoft for Edge, Apple for Safari and every browser on iPhone and iPad, the phone's own service on Android). The first time on a device, Dispand asks before using it. Your answer is kept on that device until you sign out; while it listens, **Don't use … service** takes it back.

The button isn't shown in a browser that can't recognize speech, such as Firefox on Android. If your browser blocks the microphone, allow it in the site's settings and click **Dictate** again.

### Read a message aloud

Under an agent's message, click the speaker (**Read aloud**). Your browser reads that message, and only that one: nothing is read by itself. While it reads, the same button is **Stop reading**, and **Pause reading** and **Resume reading** sit beside it. Starting another message stops the first; leaving the conversation stops it too.

It reads the message's words: code blocks are replaced by "Code block skipped", and link addresses, images and anything the message doesn't show, such as HTML, are left out. Cards such as approvals and questions are not read. The voice speaks the message's language, French or English. Dispand picks one of your device's own voices, so the text stays on it. Where the only voice for that language is online (Chrome's "Google …" voices, Edge's "Online" voices), Dispand first asks whether the text may go to that company; your answer is kept on the device until you sign out. Without any voice for the language, another voice of the device reads it, and a line under the message says so.

### Quote a message

Select text in a message and choose **Quote in reply**. The message box then shows the quoted text. To drop it, click the cross beside it (**Remove quote**).

## Stop a response

The square button by the message box (its tooltip reads **Stop response**) interrupts the agent's current turn. The conversation stays open and you can send another message. To stop the whole Job, use **Stop** on the Job's page. See [Jobs](../automate/jobs.md).

## Messages sent while the agent works

A message you send while the agent is working is queued ("Sends when the agent finishes its turn"). Until it is sent you can change it with the pencil (**Edit queued message**) or drop it with the cross (**Remove queued message**). You can also send it into the agent's current turn:

- on Claude Code, **Interrupt and send** stops the running tool and sends the message into the turn;
- on Codex and cloud harnesses, **Send now** sends it into the turn without stopping anything.

If the message is sent before you save your edit, even while you are still typing it, the thread says so and your edit goes back to the message box.

Messages left waiting while the conversation starts again (after a failure, a switch of harness, or between turns on your own subscription) are answered together in one reply. Each still shows as its own message.

## What you see in the thread

- A copy button under each text message (**Copy message**). Scroll up in a conversation with messages to see the down arrow (**Jump to latest message**).
- The agent's work in short summaries, such as "ran 3 commands" or "read 2 files". Expand them to see details.
- **Record result**: table rows the agent read, shown inline.
- A card for each Job the agent started, with **Open**. Once the Job ends, it says the rows the Job changed.
- Artifacts: code the agent generated, such as a chart or a small app. See below.
- Consults, such as "Consulting Ops…", "Ops is waiting for an answer." and **See what Ops did**. See [When agents ask agents or people](asking.md).
- **Proposal** cards with **Approve** and **Decline**. See [The Inbox](../inbox/inbox.md).
- The setup bar of steps you must do. See [Stem](stem.md#setup-steps).
- A line when the agent's settings changed ("This agent was updated since your last message.") or when its runner or model address moved.
- A line where you switched model or harness ("Switched from opus to sonnet").
- A cost line: "This conversation: about $0.42".
- **Reconnecting to live updates…** when your connection drops. It resumes on its own.

### Artifacts

An artifact is code an agent generated. You choose to run it: **Run** asks "Run this artifact?" and warns that once it runs it may send anything it holds outside Dispand. Run it only if you trust what the agent wrote. From then on it runs each time you see it, on all your devices, until you choose **Stop**. Other buttons: **Expand**, **Collapse**, **Show code**, **Hide code**. Never enter passwords or secrets in an artifact.

### When a budget pauses a chat

If a budget is reached, the thread tells you "Your message is kept." and when the reply comes: at the reset, or sooner if a manager lets the budget spend more. See [Budgets and spending](../automate/budgets.md).

## When a chat completes and how to reopen it

A chat completes on its own after 30 minutes without activity. The agent can also end it when its work is done. A completed chat is not locked: send a new message and it continues. On the Job's page the button reads **Continue in the chat**.

If a conversation stopped because of an error, the thread says why ("The conversation stopped:" and the reason) and, when you can still write, "You can send another message here." **Inspect what happened** opens a summary of the work done, with identifiers to quote in a report.

Two cases can't be reopened:

- The workspace's [data retention](../workspace/retention.md) erased the content. The thread says "Retention removed this conversation's content on" a date, then "Start a new conversation to go on."
- The agent was deleted, or the person who started the conversation left.

## Read someone else's conversation

A conversation shared by another person opens read-only. Only its owner can send messages. If a link says "This conversation isn't available", ask the person who sent it whether they still share it.
