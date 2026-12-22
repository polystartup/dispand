---
title: Review and send an agent's mail draft
description: Read, edit, review and send a reply draft an agent prepared in Gmail, from its card in the conversation or on a Job's page, or from the Inbox.
sidebar:
  order: 4
---

An agent that has the [Gmail tool](../tools/gmail.md) can prepare a reply as a draft in the Gmail account, and ask you to review it. The draft stays in Gmail. Dispand keeps each version it saves or finds there, so you can read, edit, review and send exactly one version. An agent never sends it: you do.

The agent needs the **Create a draft** action to run without asking, which is its starting value ([Tool permissions](permissions.md)). Set to ask first, it doesn't ask you: the agent's draft writes are refused.

## Find the draft

- In a conversation, the draft is a card under the agent's messages. On a Job started by a trigger, the card sits at the top of the Job's page, above its steps.
- When the agent asks for a review, the [Inbox](inbox.md) shows an item titled "Review a reply draft:" with the draft's subject. It counts once among what waits for you. Select **Open draft** to go to the conversation, or to the Job's page, with the draft open. The Inbox item has no answer form of its own: you decide on the draft, with the draft in view.

The card shows the subject, the first lines of the body, the version and where the draft stands: **Review requested**, **Reviewed by** a name, **Changes requested**, **Sent at** a time, or **No longer in Gmail**. Select **Open** to expand the draft under the card, and **Close** to fold it back. **Escape** closes it too.

## Read and edit

The open draft shows the Gmail account it is in, its version and when it was saved to Gmail, and **Open in Gmail**. Below are **To**, **Cc**, **Bcc**, **Subject** and **Body**, then the list of versions, newest first, with who made each one (the agent, a person, or a change made in Gmail) and what was decided on it.

Only the person who signed the Gmail tool in can edit and send. Everyone else who may read the Job reads the draft, and sees who can send. Separate several addresses in a field with commas.

Select **Save** to save your edits to Gmail as a new version. Saving answers no review request. **Discard my edits** goes back to the latest version.

Your unsaved edits stay in this browser, for this draft, until you save or discard them, or sign out, which removes them. Nothing unsaved reaches the server. Open the draft again in the same browser and they are restored, with "Unsaved edits from" the time you last typed. On another browser or device they aren't there.

If the draft changed since you opened it (the agent, another person or Gmail saved a newer version), Dispand says so and keeps your edits. Choose **Use my edits** to save them as the next version, or **Use version** and its number to discard them. Nothing is replaced silently.

## Answer the review request

When an agent asked for a review, the open draft says who asked and for which version. If you are reading a newer version, it says that too. Only the person asked answers it: anyone else who can read the conversation or the Job sees whom it waits for, without **Mark reviewed** or **Request changes**.

- **Mark reviewed** records that you read that version. It doesn't send anything.
- **Request changes** asks **What should change?** Select **Send feedback to** the agent to send your words. The version stays unreviewed.

Both wait while you have unsaved edits: "Save or discard your edits to answer." The answer is tied to the version you read. If a newer version appeared meanwhile, the answer is refused and you read the latest first.

## Send

Select **Send…**, apart from **Save**. It waits while you have unsaved edits: "Save or discard your edits to send." The confirmation, **Send this email?**, lists the version, the account the mail is sent from, every recipient in To, Cc and Bcc, and the review state of that version: reviewed by someone, changes requested, or **Not reviewed**. Select **Send email**, or **Keep editing** to close it without sending. A review isn't required to send: the confirmation states plainly whether there was one.

Dispand sends exactly the version you confirmed. If a newer version was saved or found in Gmail while the confirmation was open, nothing is sent and you read the latest first. After it is sent, the card says "Sent at" the time, and the draft is no longer among Gmail's drafts. An open review request closes.

## When something is wrong

Your edits are kept in each case, and Save, Send and the review answer wait until it is fixed.

- **Gmail needs a new sign-in.** The person who signed the tool in opens the tool and signs in again. Everyone else reads the last version.
- **Gmail is signed in as another account.** Sign the tool in again as the account the draft is in.
- **Gmail can't be reached.** Dispand shows the last version it saved. **Retry** reads Gmail again.
- **A save or a send is still under way.** Try again in a few minutes, or finish it in Gmail. If Dispand can't confirm that a send went through, check Gmail's Sent mail before sending again.
- **The Gmail tool was removed.** The last version is shown read only and the review request closes.
- **The draft is gone from Gmail.** If it was sent from Gmail, the card says so. Otherwise it says the draft is no longer in Gmail.
- **The content was removed after the retention period.** The versions and their decisions stay listed ([Retention](../workspace/retention.md)). Use **Open in Gmail** if the draft is still there.

## What isn't covered

- A draft with formatting (an HTML body) or with attachments is read only. Review it here, and send it from Gmail with **Open in Gmail**. Its card says so before you open it: "Send it from Gmail."
- Dispand protects a draft against a send through another way only within its own workspace. If the same mailbox is connected in another workspace, a send from there isn't stopped, and Dispand finds the draft gone at its next read.
- An edit made in Gmail in the instant between Dispand's check and its save or send is replaced by Dispand's write, as Gmail gives no way to refuse it.
- Only the catalog's **Gmail** tool, at Google's address, holds drafts for review. **Gmail (on a runner)** doesn't.
