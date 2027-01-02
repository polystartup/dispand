---
title: Triggers
description: What makes an agent work. Chat, Button, Schedule, Table change, Poll and Webhook triggers, their settings, limits and errors.
sidebar:
  order: 1
---

A trigger is what makes an agent work. Each time a trigger fires, the agent gets a [Job](jobs.md). An agent can have as many triggers as it needs, and each one has its own instructions, its own on/off switch and its own [budget](budgets.md).

There are six kinds. There is no inbound e-mail address: mail reaches an agent through a Poll.

| Kind | Starts when | Whose Job it is |
| --- | --- | --- |
| **Chat** | Someone opens a conversation with the agent. | The person who writes. |
| **Button** | Someone presses **Start**, or a button on a page. | The person who presses it. |
| **Schedule** | The clock reaches a time you set. | The trigger's owner: the person who created it, until someone takes it over. |
| **Table change** | A row of a primitive table is created, changed or deleted, or another agent's Job is created, finishes, or fails or is stopped. | The trigger's owner: the person who created it, until someone takes it over. |
| **Poll** | A tool lists something new. | The trigger's owner: the person who created it, until someone takes it over. |
| **Webhook** | Another service calls the trigger's URL. | The trigger's owner: the person who created it, until someone takes it over. |

The Job's person receives its Approvals first and can stop it from its page; so can a manager, except for a chat, a Job a chat consulted, or a workflow run. For a schedule, a table change, a poll or a webhook, the trigger stays its owner's when someone else edits it: its later Jobs are still theirs, and a schedule's still use their subscription. Someone else makes it theirs only by taking it over. Who reads a Job and where its Questions go are in [Jobs](jobs.md) and [When agents ask agents or people](../agents/asking.md).

A trigger keeps its kind for life: to change it, create another trigger. A **Chat** trigger and a **Button** trigger can be switched into each other.

## Create a trigger

1. Open the account menu, then **Agents**, then the agent.
2. Open the **Triggers** tab and select **New trigger**.
3. Type a **Name** (up to 100 characters).
4. Under **Starts with**, pick **Chat**, **Button**, **Schedule**, **Table change**, **Poll** or **Webhook**. A line under the choice describes it.
5. Write the **Instructions**: what the agent is asked to do each time the trigger fires (up to 100,000 characters). They are required for every kind except **Chat**. A **Chat** trigger starts with the person's own words.
6. Fill in the settings of the kind, below.
7. Select **Create trigger**. For a trigger that starts by itself (any kind but **Chat** and **Button**), you can select **Create, off** instead: it starts nothing until you turn it on ("Off, it starts nothing until you turn it on: try it first."). To turn it on, open it and turn off **Off** (a schedule) or turn on **Enabled** (the other kinds).

A **Table change** trigger can also be created from the table: its **Triggers** tab lists every agent's triggers on it, and its **New trigger** asks for the agent, then opens this form on that table (see [Triggers of a table](../data/tables.md#triggers-of-a-table)).

To try a schedule, a poll or a table change, saved and on or off, open it and select **Try it now** (a schedule), **Try it on this item** after a **Check** that found an item (a poll), or pick a change under **Try it on a recorded change** and select **Try it on this change** (a table change). One Job starts now, from the trigger as saved, and its page opens. A poll's trial reads the poll again and starts on that item; it counts toward the checks' limit below, and the button shows only while the sheet's settings are the saved ones. The Job is yours and marked a trial. A trial is not a rehearsal: nothing changes unless you approve it, and what you approve happens for real (the button's hint says so: "Starts one trial Job now, from the trigger as saved. Nothing changes unless you approve it, and what you approve happens for real. The trigger stays as it is."). It runs on your own subscription where the agent would use it for your work (see [Use your Claude or ChatGPT subscription](../runners/subscriptions.md)), else on the workspace's credential, and it asks no other agent. A table change's list holds the latest changes of its table that the trigger watches and whose row meets its **Only if** conditions now; a change its conditions refuse isn't listed and can't be tried. A trigger on other agents' Jobs can't be tried. The trigger stays as it is: nothing of its schedule, polls or limits changes. Where the agent runs only on personal subscriptions and you have none enrolled on its runner, or on a runner too old for it, **Try it now** is off and says why.

A trial is tagged **Trial** in the agent's **Jobs** tab and in **Runs**. Its page opens with a banner, "This Job is a trial": each change it wants waits for your approval in the Inbox, what you approve happens for real, and what you skip doesn't happen. While the trigger is off, the banner also says "Its trigger is still off: nothing starts it on its own until you turn it on."

Each Approval a trial asks, in the Inbox, is tagged **Trial** and says "Nothing happens unless you choose Do it for real, and then it really happens. If you skip it, the agent goes on without it." The notice on your phone says "*agent*'s trial needs your decision. Nothing happens unless you approve, and what you approve happens for real." Its buttons are **Do it for real** and **Skip** instead of **Approve** (or **Allow**) and **Deny**. After **Skip**, the agent goes on without that change.

On the banner, you who tried it can:

- Select **Turn it on**, while the trigger is off. It starts from now: a schedule runs at its next time, a poll records what exists and starts no Job for it, this trial's item included, and changes made to a table while the trigger was off start no Job, except one made in the last few seconds. If the trigger was changed since the trial, the page asks you to try it once more first.
- Select **Try once more**, on the same input: now for a schedule, the same item for a poll (if the poll no longer finds it, the page says so), the same change for a table change (if it no longer fits, for example once the trial changed that row, pick another change in the trigger's sheet).

A trigger that an agent proposes, Stem included, and that starts by itself is made off, unless the proposal says otherwise: its approval card says "Off until you turn it on." Turn it on once you are ready.

To edit a trigger, select it in the list, change it and select **Save**. A trigger that comes from a [plugin](../tools/plugins.md) can be edited but not deleted from here.

To delete one, select **Delete trigger**. Dispand asks first, and says how many forms on [pages](../data/pages.md) start the trigger, everyone's pages included, and how many of them are on other people's pages, without naming them: those forms are deleted with the trigger. It also says how many pages built by agents start it: those pages stay, but their button for it stops working. **Cancel** keeps everything. While the trigger is on, **Turn off instead** only switches it off, so it starts nothing and its forms stay. Deleting can't be undone. When an agent proposes deleting a trigger, its approval card counts these forms and pages the same way.

Every member can create and edit triggers. Only managers set the trigger's budget (see [Budgets and spending](budgets.md)).

For a trigger that starts by itself (any kind but **Chat** and **Button**), the sheet says above **Save** whose its Jobs are, so who receives their approval requests first. Saving someone else's trigger leaves it theirs, and they aren't told; Jobs already started stay whose they were. When its owner can no longer open the workspace, the sheet names no one: its Jobs' approval requests go to the agent's creator, or else the organization's owner, until someone saves it, which makes it theirs.

:::note
Any member can chat with any agent: if the agent has no enabled **Chat** trigger, Dispand creates one named "Chat" when someone starts a conversation. See [Chat with agents](../agents/chats.md).
:::

## Private triggers

A trigger is open to the workspace, private to its owner, or open to the people and teams on its list (**Custom**, see [Who has access](../workspace/who-has-access.md#agents-and-triggers)).

- **Open to the workspace**: every member sees it, edits it and starts it, and reads its Jobs.
- **Private**: only its owner does. Its Jobs are private conversations: they are listed under the trigger, not among the owner's chats, and can't be shared. They ask their questions to the owner alone, use the owner's private memory with the agent, and never start a trigger set to **Another agent's Job**. The code of a [built page](../data/pages.md) can't start it, even when its owner has the page open.

A new trigger's form has **Who has access**, with **Private** and **Workspace**, when it uses a private account: when it polls one, or when its agent may use one (a tool's private account, see [Private and shared accounts](../tools/tools.md#private-and-shared-accounts)). A trigger that uses a private account is **Private** by default, and the form says "Only you see this trigger and its Jobs, which may use your {tool} account." Only the person whose account it is, as the trigger's owner, can choose **Workspace**; the form then says "Everyone in the workspace will read what its Jobs bring back from your {tool} account." Either way, the trigger uses the accounts that line names, as they are connected when you read it, and no other. While you have none connected, the lines are "Only you see this trigger and its Jobs." and "Everyone in the workspace sees this trigger and its Jobs.", and the trigger uses none. To anyone else the option is off, with "Only {person} can make this trigger visible to the workspace, because it uses their private account." The owner of a trigger open to the workspace reads "People in the workspace can change what it reads with your account." A trigger that uses a private account becomes private when you create it, and when your own change makes it use one: the form then shows **Private**, and you can choose **Workspace** before you save. On a trigger that exists, **Who has access** says who has access and whose it is, and **Change** opens the dialog "Who has access to {trigger}", with **Private** and **Workspace**, **Custom** too unless it is a chat's or a plugin's, then **Save access**. A trigger with a list can't become a chat's: make it **Private** or **Workspace** first. Whoever manages its access changes it there, but only its owner changes it for a trigger that uses their private account; anyone else reads the line above. The dialog says the same lines as the form, and its save uses the accounts it names. A chat's stays in its form. Giving an agent its first tool with private accounts also makes your own triggers on that agent private, those open to the workspace included. They run without your account until you allow each one in its form. Other people's triggers on it stay as they are.

When you open a private trigger to the workspace, what it took in while it was private is deleted from it, for you too: its latest polls, the items they found, the deliveries it received, and those still waiting, which start no Job. For a poll or a webhook, the dialog says so before you save: "Everything it collected while private is deleted, including what arrives until this change is applied." Under it, it says what is there now: "{n} waiting items will be dropped." and, for a poll, "Its poll history will be cleared." An item or a delivery it already took isn't taken for a new one afterwards. The Jobs it already ran stay private to you. The table changes that wait on it stay, because those rows belong to the workspace, and start Jobs that everyone reads: the dialog says how many before you save ("{n} waiting table changes will start Jobs of the workspace."). The [Audit](../workspace/audit.md) keeps its records: to people who can read it, they say that polls ran and deliveries came, when, how many items and how big, never what they held. For a poll or a webhook, the dialog says so before you save, whether anything else goes or not: "The Audit keeps how many items it received and their size, never their content." What comes in after you save is the workspace's, and stays when someone takes the trigger over. A poll still reading its pages as you save stays in the history, with only what it finds from then on. If more items wait by the time you save than the dialog counted, nothing is changed: the dialog says "Access was changed by someone else. Check it and save again." and reads the trigger again, with the number that waits now, before you save again.

When an agent proposes to create a trigger that would use your private accounts, or to change who has access to yours, the proposal names those accounts, in the same line as the form. The trigger is opened for those alone. If you connect another account between your approval and the change, the trigger doesn't use it: allow it in the trigger's form. After any other proposal that has a trigger start using your account, one that takes a trigger over included, you allow it in the trigger's form. When an agent proposes to open your private trigger, or to take over a poll of a private account, the proposal also says what is deleted, in the form's words, before you approve it. The counts are those of the moment you read them: whatever has come in by the time the change is applied goes too, however many. Approving an opening agrees to the sentence, which covers what waits and the poll history even when none was there as you read it. A take-over names only what it counted: if items wait when it named none, the change is refused, nothing is deleted, and the agent has to propose it again for you to look at.

A trigger can use a private account only once its owner allows that account on that trigger, for example after you connected your first account on the tool, after someone took the trigger over and gave it back, or after you disconnected or shared your account, connected another one, left the workspace and came back, or signed in again where Dispand couldn't confirm it is the same account. Until then its Jobs run without the account and never ask for it. Its owner alone reads "This trigger runs without your {tool} account until you allow it." in the form, with **Allow it to use my {tool} account**, which leaves who has access as it is. While your account isn't connected, or its sign-in stopped working, the form says "This trigger runs without your {tool} account: connect it in Tools, then allow it here." instead, and its Jobs and skipped polls say that the tool needs your sign-in and how to connect it. The button covers the accounts it names, and no other. It is the same when you save a trigger as **Private** or **Workspace**: it covers the accounts the form named, even if someone gives the agent another tool while the form is open, and nothing the trigger was allowed before is kept. An account whose sign-in stopped working isn't named, so the trigger loses it: when your save or the button would do that, the form says so first, "Saving drops your {tool} account, whose sign-in stopped working. Sign in again, then allow it here." When that account is the one a poll reads, changing who has access to the trigger makes the poll start from the present, and the items still waiting are dropped: the dialog says how many first ("{n} waiting items will be dropped."), and if more wait by the time you save, nothing is changed and it reads the trigger again. An agent's proposal that does this, even one that only sets the access the trigger already has, says on its card how many waiting items go; approved without agreeing to that, it is refused and nothing is dropped. A save that leaves who has access and what it polls as they are keeps it. An account you connect after you opened the form, the first one or another in its place, isn't covered: the form asks for it again. When its agent is given another tool with private accounts later, or given back one you didn't allow, the trigger runs without your account there, the first you connect included, and the form names it until you allow it. Allowing the agent on that account, in a chat or your Inbox, doesn't allow the trigger.

A **Chat** trigger never becomes private this way: each person's chat uses their own account already.

Its Jobs then use the account of the trigger's owner, and only theirs:

- Only the owner can open the trigger to the workspace, or point it at a private account. Once it is open, everyone reads its Jobs, with what those read in the owner's account.
- When someone else edits a trigger open to the workspace, it goes on using the owner's account. People in the workspace can change what it reads with your account, a poll's arguments included.
- When someone takes the trigger over, or someone has it poll another account, its Jobs use no private account until its owner selects **Allow it to use my {tool} account**, or changes who has access.
- The first time the agent tries to use the account in one of these Jobs, its owner is asked once, in their [Inbox](../inbox/inbox.md#a-tool-approval). The Job doesn't wait: it goes on without the tool, and the trigger keeps running. Once the owner selects **Allow**, later Jobs use the account. If they select **Deny**, the trigger's Jobs don't ask again, and the agent can still ask in a chat.
- What the owner allowed is this agent with this account. When someone changes the agent's instructions, skills or model, nothing is asked again and nothing pauses. When someone gives the agent another tool with private accounts, the trigger's Jobs run without that account until the owner allows the trigger to use it; then the owner is asked once about the agent there too. When someone takes a tool away from the trigger's agent, the trigger's Jobs, and the agents they consult, stop using the owner's account there; given back, they use it again.
- A poll of a private account only reads: it can call only the actions the tool marks read-only. Someone who picks another one reads "A poll of a private account only reads: the tool doesn't mark this action read-only."
- Dispand checks a poll's action each time you save it, on or off. You can always turn a poll off, even when its action can no longer be read.
- A poll doesn't ask: you chose what it reads. When you remove the agent from your account, its polls of that account record nothing until you allow the agent again, then start from the present.

People who manage the workspace know that a private trigger exists, on which agent, whose it is and what it costs, under the name "Private trigger". On the agent's page the trigger shows as a row, "Private, {person}'s", with what it cost this month and **Delete**. They can't open it or turn it off. **Delete** asks "Delete {person}'s private trigger?" and says how many forms on pages go with it; **Delete trigger** confirms, and it can't be undone. When its owner leaves the workspace, a private trigger stops and stays there until the owner is back or a manager deletes it. A private trigger that came with a plugin doesn't follow the plugin's updates.

The triggers of a [private agent](../agents/agents.md#private-agents) are all private, and can't be opened while it is ("This agent is private, so its triggers are too: open the agent to the workspace first."). Opening the agent leaves them private: open each one here. A trigger already open to the workspace when its agent is made private stays so: it can be saved as it is or made private, but not opened again or taken over until the agent is opened.

A private trigger goes with its agent: deleting the agent deletes its triggers, other people's private ones included.

### When you can no longer open a trigger

When you are still in the workspace but can no longer open your trigger or its agent, say someone else made the agent private, the trigger starts nothing and what it receives waits, as on hold: up to 100 deliveries for a webhook, and a schedule's missed times, which fire once, for the latest, when it can start again. A poll reads nothing meanwhile, and reads again from where it stopped. Your [Inbox](../inbox/inbox.md) gets one item, "One of your triggers is waiting: you can no longer open its agent." (or "…you can no longer open it."), and asks you to ask a manager for access: it doesn't name the trigger, the agent or whose the agent is while you can't open them, unless you hold Oversee, when it names whose the agent is and asks you to ask them. It goes if the trigger is deleted or turned off. You can't close it: it closes by itself, "Access is back: its work goes on.", once you can open them again, within a few minutes even while the trigger is on hold, and what waited starts. The [Audit](../workspace/audit.md) records that the trigger was held and released. A private trigger whose owner left the workspace stops as above: nothing waits for them, and a webhook's URL answers as an unknown one.

A poll waits the same way when you can no longer use the tool account it reads: its item says "…you can no longer use the tool account it reads." and asks you to ask a manager for access. It reads again once you can use the account.

Jobs a trigger started before it became private stay readable by the workspace.

## Settings of a trigger

- **Enabled**: when off, the trigger starts nothing. The switch appears once the trigger exists. For a schedule it is the **Off** switch inside the schedule settings, the other way round. What arrives while a trigger is off is lost: to keep it, [put the trigger on hold](#put-a-trigger-on-hold) instead.

  Turning it off discards what waits: poll items, webhook deliveries and table changes that wait (for the hour's cap, a running Job or a budget) are refused and never start a Job. Turning it back on makes a poll's next run a new baseline, so those items don't return. Let the waiting items start first: **Latest deliveries** shows the last 20 deliveries, waiting ones included, but **Latest polls** covers only the last 5 polls, so an older poll item can still be waiting unseen.
- **One at a time**, for a **Schedule**, a **Table change**, a **Poll** or a **Webhook**: a Job from this trigger never starts while another Job from it is still going. What happens to the fire differs by kind:
  - **Schedule**: the time is skipped.
  - **Table change**, **Poll** and **Webhook**: the change, item or delivery waits until the Job ends.
- **Fields agents may filter on**, for a **Poll** or a **Webhook**: one JSON path per line (`pull_request.number`, read in a webhook's JSON body or in a poll's item), none by default. An agent's Job that waits for this trigger's next item can wait only for an item whose listed fields are, or aren't, a value it gives, see [When a Job waits](jobs.md#when-a-job-waits). Only a text, a number or a true/false value is compared: a field holding an object or a list, or missing, meets no filter. An agent can learn the value of a listed field by trying values, so listing a field is your consent to that. Only someone who may edit the trigger changes the list; an agent can only propose it, and its approval card shows the fields. A field you remove ends the waits that filter on it as unmet at their next check, and the agent is told which field. The [Audit](../workspace/audit.md) records the field names, never a value.
- **Runs on**, for a **Schedule**, a **Table change**, a **Poll** or a **Webhook**: **Your subscription** (offered once you enroll one on a runner) or **Workspace model key**. Its Jobs run on its owner's [subscription](../runners/subscriptions.md) whoever or whatever sets it off, as for a schedule (see [Schedule](#schedule)).
- **Done when**, for every kind but a **Chat**: what each Job must leave behind, checked by Dispand when the Job ends, never by an AI. A Job that ends without it is **failed**, with the reason "Finished, but its result isn't there" and the check it missed, so it reaches your Inbox like any failure. There are two checks, and you can set any of them:
  - **It added or changed a row in**: pick a table. The Job must have added or changed at least one row of that table itself, a row it imported from a CSV file included (its dry run adds none).
  - **The row that started it**, for a **Table change** of created or changed rows: select **Add a check on the row** and set a field, a condition and a value, as in a table's **Filter** (up to five, all of which must hold). They are read on the row as it is when the Job ends. With **Status is Sent**, a Job that ends before it sets Status to Sent fails.
  - **A command passes on the branch**, for an agent that runs on a [runner](../runners/index.md): a **Command** (`npm test`, say), the **Repository** (its `https://` address) and the **Branch** the Job pushes its work to, and if needed a **Time limit, in minutes** (1 to 120, 20 if left empty). When the Job ends well, the runner it used clones the branch's latest commit from the repository into a fresh folder, and runs the command there, in a sandbox of its own: only a runner image under gVisor runs checks; a plain install refuses them. The Job must push its work to that branch first: what is only in its run folder isn't checked. The command gets no secret of the workspace and no model key. The Job waits for it ("Checking…" in the Job lists). If the command exits with another code than 0 or runs out of time, the agent is told what failed, with the end of its output, and tries again in the same Job, up to its **Tries** (1 to 6, 3 if left empty); a check that couldn't run uses no try. Meanwhile the Job lists say **Correcting (try 2 of 3)**. While it works, the agent can also run the same check itself on what it pushed so far: its result comes back to the agent alone and counts for nothing, as only the check when the Job ends decides. A Job's runners run at most 10 checks, the agent's own included: past them, the agent gets no more tries, and the Job waits for you with **Accept without proof** or **Mark it failed**. When its tries are used up, or the Job reached its limit per Job, the Job waits for you in your Inbox: **Give it 2 more tries**, **Accept without proof** (the Job succeeds and shows "Accepted without proof by" your name; it never counts as checked), or **Mark it failed**. Only you, or a manager of the workspace, can accept or fail it; an agent the trigger names may first send it back (below). If the command can't run (the runner is gone or a plain install, the repository has no such branch, the repository isn't public), no try is used: the work is done and only its proof is missing, so the Job waits for you with **Run the check again**, **Accept without proof** or **Mark it failed**. A check cut short by a runner stopping or restarting runs again by itself first. The same Question comes if the agent's earlier conversation is gone when it would try again. If you leave the workspace, it goes to the agent's creator if they manage the workspace, else to the organization's owner, and moves on the same way if the manager holding it stops managing the workspace. A public repository is read without any sign-in. Once the Job opened a private repository with the GitHub tool's **checkout_repository**, its check runs only on a repository it opened (another one can't run, uses no try, and waits for you with **Accept without proof** or **Mark it failed**), cloned through Dispand with the tool's access, which ends once the clone is done, and the check's command reaches only the package registries, as the Job does; this needs an up-to-date runner. The check reads the branch as it is on GitHub, except a push of that branch Dispand keeps for **publish_branch**: then the check runs on the commit Dispand kept, the one **publish_branch** would send, before anything reaches GitHub, cloned through Dispand as for a private repository (its command reaches only the package registries, and it needs an up-to-date runner). If the tool's access changed since the push, push again. A trial of the trigger runs no check, and fails for that reason: start a Job of the trigger to check its work.

  Under **Which branch**, pick **The branch the Job publishes** in place of naming one, so that Jobs of one trigger that run side by side each have their own branch. It needs a GitHub repository, the only kind **publish_branch** sends to. The check then runs on the exact commit the Job's own **publish_branch** sent to the repository, never on a branch the agent names in a message. A Job that published no branch of that repository has nothing to check: its check couldn't run ("This Job published no branch"), and the Job waits for you with **Accept without proof** or **Mark it failed**. If the branch is at another commit than the Job published when the check runs (someone pushed to it since, or the Job pushed again without publishing), the check couldn't run either, and its result doesn't count. If the Job's last **publish_branch** sent a stack of several branches together, the check couldn't run either: no single branch can stand for them. No try is used, and the Job waits for you with **Accept without proof** or **Mark it failed**; to check a stack, name a branch in the check instead. After a failed check, the agent is told to publish its fix before it finishes again. Its own **check_now** waits until it published a branch. Only the published commit counts: the agent can still run its tests in its own run folder before it publishes, but nothing is checked by Dispand before **publish_branch** sends it. A public repository works the same way: the check is cloned without any sign-in, but only a branch sent with **publish_branch** counts, never one the agent pushed any other way. A workspace archive brings this choice back no more than the command.

  **When tries run out** can let another agent look first: pick **Let *name* send it back first** in place of **Ask the person the Job runs for**. It lists the agents the trigger's agent may consult (**May consult** on its page), never the trigger's own agent nor a private one, and an agent that decides for a trigger can't have its own triggers decided by an agent, nor the other way round. Only someone who may set the check's command picks it, never an agent. When a failed check leaves the Job out of tries, the agent opens a Job of its own that reads the check's result and the Job's work, with what its person may open and on the same subscription, and counts toward the Job's limit per Job. It can only **send it back** with guidance, which gives the Job 2 more tries, or **leave it to you** with a reason: accepting or failing the Job stays yours. Meanwhile the Question is already in your Inbox, saying "*name* is looking at this. You can still decide.", with no notification; your answer first ends the agent's. You are notified once it leaves it to you, or after 60 minutes without a decision. An agent that took part in the work (the Job's own agent, one it consulted, or one whose Job started it) doesn't look at it, and the Question says so. The proof card shows each send-back, "Sent back by the agent *name*", with its guidance as the agent's own words. What stops it going on forever is the same as for your own tries: at most 10 checks per Job, and its limit per Job. Its page lists the triggers it decides for under **Decides for**, each with **Remove**; an agent's **Triggers** tab says how many of its triggers an agent decides for, with **Take back all**. Taking it back ends the decisions still open, and their Questions are yours at once. A trigger that lets an agent look first can't be made private: pick **Ask the person the Job runs for** first. A workspace archive never brings back who decides.

  Switch on **Then wait for GitHub's checks** to also wait, once the command passes, for the checks GitHub runs on that same commit (with **The branch the Job publishes**, the commit the Job published): its check runs and statuses, and the checks the base branch of each of its open pull requests (or the repository's default branch) requires, by branch protection or ruleset. **Wait at most, in minutes** gives them 1 to 240 minutes (60 if left empty). It needs a GitHub repository. Dispand reads a private repository's checks with the access of the GitHub tool that opened it, and a public repository's without any sign-in, so a private repository needs the Job to open it with **checkout_repository**; it only reads them, and reads again 1, 2, 4, 8 and 16 minutes after, then every 10, and a last time 30 seconds before the time is up. While it waits, the workspace can't be put on hold. The Job lists say "Checking…" from the command's pass on, and its page says "Waiting for GitHub's checks". The Job succeeds only once every check finished well, every required one among them (one required from a GitHub App only counts from that App), and there was at least one: its page then says "Checked by GitHub". Dispand reads the branch again just before, so a push meanwhile makes the proof out of date. A check that fails counts as a failed try: the agent is told which ones failed and tries again, as for the command. If they haven't all finished in time, if GitHub refuses the repository or hides the checks the branch requires (a ruleset that requires workflows or code scanning counts as hidden, as Dispand can't tell which checks they make or read their alerts), if a repository the Job opened while public isn't public any more, or if the branch on GitHub moved past the commit the command passed on, no try is used and the Job waits for you with **Run the check again** (the command runs again on the branch's latest commit, then GitHub's checks), **Accept without proof** or **Mark it failed**. While a push Dispand keeps for **publish_branch** isn't published yet, its checks are waited for.

  An agent, Stem included, can propose a check with a trigger, but only where every Job should leave a row: its approval card shows it under **Done when**. A plugin's trigger can come with its check, and a plugin update that changes it shows the change under **Done when** for you to review. A Job keeps the check its trigger had when it started. If the table or a field the check names is deleted, the check is skipped: no Job fails because of it, and the sheet says "This check is skipped until you fix it."

  Only a workspace manager sets or changes a command, or which branch it runs on, on the trigger's sheet: an agent, a plugin's trigger and a member can't, though a member may still save a trigger whose command a manager set. A workspace archive never brings a command back: set it again after an import. A command that is half filled in (a command without its repository or branch, say) is refused when you save.
- A **Spending** section, once the trigger exists, with the trigger's own budget and limit per Job. See [Budgets and spending](budgets.md).

A signing secret and spending limits have their own buttons (**Save secret**, **Apply spending limits**). While one is typed but not yet saved, the sheet's **Save** refuses and says which, so nothing you typed is lost when the sheet closes.

The list of triggers shows a line for each one: its kind, and for a schedule its next time and its last fire as "Last: {when}, {status}". The status is **started**, **skipped, a Job was still going** or **refused** (with the reason). **Off** shows while the trigger is off, **On hold since** while it is on hold, and **Waiting for a budget** while a budget holds it.

## Put a trigger on hold

A trigger on hold goes on listening and keeps what arrives, and starts no Job until someone releases it. Use it to stop a flood, or while you fix the agent. A **Schedule**, a **Table change**, a **Poll** or a **Webhook** can be put on hold. A **Chat** or a **Button** can't: only a person starts it.

On the agent's **Triggers** tab, open the menu of the trigger (the three dots) and select **Hold**. It holds at once: holding loses nothing. Any member can hold or release a trigger, and it stays its owner's. Jobs already started go on: stop each from its [page](jobs.md#stop-a-job).

The trigger's line then says since when it is on hold and how many items, changes or deliveries wait. What waits is kept as long as the trigger is on hold.

- A **Schedule** keeps no count: it runs once when released, for the latest time it missed.
- A **Webhook** keeps up to 100 deliveries. Past that, new ones get `429` until you release the trigger, and some senders don't try again.
- A **Poll** keeps up to 1,000 items (a few more when the last page it read holds more), then stops reading: its line says "Stopped reading at 1,000 waiting: release to go on." Once released, it reads on from where it stopped. A tool that returns only recent items may no longer list what came meanwhile, so the poll may miss it.
- If a budget also holds the trigger, the line says "On hold · also waiting for its budget". Once released, what waits still waits for the budget. See [Budgets and spending](budgets.md).

To go on, open the same menu and select **Release**. Dispand says how many wait and since when, then you choose:

- **Release**: what waits starts within about 15 seconds, in the usual order, within **At most, Jobs an hour**, **One at a time** and the budgets.
- **Drop them**: Dispand asks once more, then drops everything that waits. It starts no Job and can't be brought back. The trigger stays on hold.
- **Keep on hold**: nothing changes.

If more arrive while you choose, **Release** and **Drop** change nothing: Dispand shows the new number and you choose again.

Editing a trigger on hold leaves it on hold. Some edits drop what waits, and the sheet says so before you save, with how many wait:

- **Poll**: you change what it reads (its tool, action, arguments, **Items at** or **Item id at**). All its items are dropped.
- **Table change**: you pick another table, or fewer changes or fields. The changes that the new settings no longer match are dropped.
- **Schedule**: you change its times or its **Timezone**. The run it missed is dropped.
- **Webhook**: you change **Only these events**. The deliveries whose event is no longer on the list are dropped.

What waits is dropped too if you turn the trigger off or delete it. When you turn it off, Dispand first asks "Turn off and drop {count} waiting?": choose **Turn off and drop** to go on, or **Keep on hold** to change nothing. The delete confirmation says how many wait.

On a plugin's trigger, **Reset to the plugin's** or **Take the plugin's** on **When it fires** can drop what waits too. Dispand first asks "Drop {count} waiting?": choose **Drop** to go on, or **Keep them** to change nothing.

If more arrive while you choose, nothing changes and Dispand shows the new number.

An agent with the right [**Change tables and fields**](../agents/agents.md) can hold its own triggers, and release those it held itself, without asking. To release a trigger a person put on hold, turn it off, delete it or change it in a way that loses what waits, or to hold or release another agent's trigger, it needs your approval. In the [Inbox](../inbox/inbox.md#a-proposal), a proposal that would lose what waits says how many go with it, in the same words, counted when you open it. If you put a trigger on hold after the agent proposed such a change, your hold wins: approving the change drops nothing, its item says that the trigger changed since, and the agent can propose it again. An agent can never drop what waits.

## Chat

A conversation with the agent. See [Chat with agents](../agents/chats.md). The agent's Job lives as long as the chat does: a chat completes after 30 minutes without activity, and a new message reopens it.

## Button

One click starts the Job. In the trigger list, a **Button** trigger has a **Start** button. After you press it, Dispand opens the Job's page.

Both **Chat** and **Button** triggers have **Add to a page**, which puts a form for the trigger on a [page](../data/pages.md), so people can start it from there.

## Schedule

The Job starts by itself, on a schedule.

1. Under **Repeat**, pick **Every hour**, **Every day**, **Weekdays**, **Every week**, **Every month** or **Custom**.
2. Fill in what the preset asks: **Minute** past the hour, **Time**, the **Day** of the week, or the **Day of the month** (up to the 28th, so every month has it).
3. For **Custom**, type a **Cron** expression of five fields: minute hour day month weekday, for example `*/15 9-17 * * 1-5`. Use numbers, not `H`.
4. Check the **Timezone**. A new schedule starts at 09:00 every day (`0 9 * * *`) in the budget time zone, or in your browser's until a manager sets one.
5. **Next runs** shows the next three times in that zone, and **Recent** shows the latest fires.
6. Under **Runs on**, pick **Your subscription** (offered once you enroll one on a runner), or **Workspace model key**. On someone else's schedule, their subscription (for example **Ada's subscription**) keeps it on theirs.

A cron expression or time zone that can't fire is shown but never saved: the sheet says "Fix the schedule first".

After downtime, the times a schedule missed collapse into one fire, for the latest of them. If a schedule reaches a budget, it waits and then fires once for its latest time, unless its Jobs run on its owner's own subscription or on a model that doesn't charge: no budget holds those. A subscription that needs signing in again doesn't count until its owner signs in: a schedule with no other way to run waits for the budget.

A schedule's Jobs run on its owner's [subscription](../runners/subscriptions.md) when they have one enrolled on the runner, even after someone else edits the schedule, its agent or its instructions; the sheet says who changed it last. Otherwise, and when **Runs on** is **Workspace model key**, they run on the runner's model key, or on a bare install on the machine's own CLI login: see [Model keys and machine logins](../runners/credentials.md). Kept on the workspace model key, they never use your own Private model key either. Anyone who can edit the schedule can put it on the model key; only its owner takes it back. Picking **Your subscription** on someone else's schedule makes it yours when you save: its future Jobs and their approval requests come to you. **Make it mine**, next to the owner's name above **Save**, does the same for any trigger that starts by itself, without changing what it runs on. An agent such as Stem may propose either change: the approval card shows **Runs on** before and after, and only you can approve putting a trigger on your own subscription. Taking over a button or a chat trigger shows **Its Jobs** instead: only whose they become, since a Job someone starts by hand runs on that person's subscription anyway. The runner must also be online at the scheduled time. A Job for a runner that is off, such as a laptop that sleeps, waits and starts when the runner reconnects, so for work on a schedule, use a machine that stays on. See [Runners](../runners/index.md).

In a workspace [loaded from a copy](../workspace/export.md#who-comes-with-it), a trigger that starts by itself (any kind but **Chat** and **Button**) whose owner was invited says "Off until Bob accepts their invitation." It can't be turned on before then, unless you choose **Make it mine**. Once they accept, it is theirs again, on or off as it was in the copy.

A **Chat** or a **Button** of theirs keeps working for everyone meanwhile. Its Job is the person's who starts it: it uses their subscription or the workspace's model key, never the subscription of someone who hasn't accepted.

## Table change

The Job starts when a row of a table changes, and is told the change.

1. Under **Table**, pick the table. Only **primitive** tables are listed, plus **Another agent's Job**.
2. Under **Starts when**, tick **A row is created**, **A row is changed** and **A row is deleted** as needed (at least one).
3. For changes, **A change to** lets you tick **Any field** or only some fields. A field ticked here can't be deleted from its table while the trigger is on.
4. Under **Only if**, select **Add condition** to start a Job only when the row's values say so: a field, a condition and a value, as in a table's **Filter** (up to five, all of which must hold). With **A change to: Status** and **Status is Approved**, the trigger starts when Status becomes Approved. A sentence at the top of the trigger's settings says when it starts, built from them, for example "Starts a Job when a row of Leads is created, but only if Stage is New." A row created with Stage Lost then starts nothing.
5. Set **At most, Jobs an hour**: a whole number from 1 to 1000, default 60. Past it, changes wait their turn and none is lost.

Conditions are read on the row as the change left it, whenever Dispand matches it, a few seconds later: a new row's first values, a deleted row's last ones, and for a changed row, its values now with that change's own over them. So two changes in a few seconds are each read as they were: setting Status to Draft and back to Approved starts one Job, and a row added blank then approved starts one, from its change. A change that doesn't meet them starts nothing and leaves no line under **Recent**. A change that waits its turn (the hour's cap, **One at a time**) isn't checked again when its Job starts. Renaming a choice renames it in the conditions too. If a field a condition uses is deleted, or changes type so that the condition no longer applies to it, or the choice a condition names is removed, the trigger starts nothing and its sheet says "A condition no longer fits the table: this trigger starts nothing until you fix it." Conditions aren't offered for **Another agent's Job**. An agent, Stem included, can propose a trigger with conditions: its approval card lists them under "Only if every one of these holds:".

A table is primitive when someone turns on **Changes to its rows are events** in its menu, under **Events and parent** (see [Tables](../data/tables.md)). If no table is primitive yet, the list says "No table's changes are events yet: open a table's menu, Events and parent."

While the trigger is on, its table can't be deleted, and **Changes to its rows are events** can't be turned off. Turn the trigger off or change its table first.

The agent must be able to read the table. If it can't, saving fails with "The agent can't read this table: give it data on the table first." If the table isn't primitive: "Only a primitive table's changes start Jobs: make the table primitive first." A change made by this same agent's own Job doesn't fire it again: it shows "Skipped: this agent's own Job made the change".

**Another agent's Job** fires when a Job of an agent is created (**One is created**), finishes (**One finishes**) or **One fails or is stopped**. It covers only the workspace's Jobs and shared conversations: a private conversation's Jobs never fire it. See [Private and shared conversations](../agents/conversations.md).

Questions and Approvals can't start Jobs.

### Take next

By default a table change trigger starts one Job for each matching change, at once. With **Take next**, the table
is a work list instead: a matching row waits, and when the agent has room, Dispand takes the best waiting row at
that moment, checks its conditions again, and starts one Job for it.

- **Which rows wait.** Dispand looks at each row as it is now. A row waits when it has been created or changed, by a
  person or by another agent's Job, since its last outcome on the list (taken, dropped, stopped or ended), and it meets
  the trigger's conditions now. A row that stops meeting them leaves the list, and comes back when it meets them again.
  The order in which changes arrive doesn't matter: only whether the row changed after its last outcome. When you turn
  **Take next** on, every row already in the table goes on the list, except rows not changed since the table was made
  primitive: those join at their next change.
- **The order.** The highest **Priority** first: the trigger's priority column is a number column (higher first) or a
  single-choice column (the choice listed first goes first). A row with no priority goes last. At equal priority, a
  Job that would run on a person's own subscription goes before one that spends the workspace's API money; a lower
  priority never goes first because it is cheaper. Then the row that has waited longest. Priority is read when the
  row is taken, so changing it on a waiting row changes the order.
- **Two tables, one place.** Priority orders the rows of one table only: it is never compared with another table's.
  When lists on two tables wait for the same free place (on the same runner), a Job that would run on a person's own
  subscription goes first, then the row that has waited longest, whatever its priority. To have one order across all
  your work, put it in one table, with one priority column.
- **Room.** A row is taken only when the agent's runner (with Match tags, a runner its tags match) has a free place and nothing else waits for one there:
  conversations and other Jobs go first. The hourly cap, budgets and a trigger on hold still apply.
- **After its Job.** A finished Job leaves its row **Done**; a failed or stopped one leaves it **Failed** or
  **Stopped**. None is taken again until the row changes, or until someone chooses **Take again** on it in the work list. A change made while its Job runs doesn't stop or move the
  Job: the row waits again once the Job ends. A change made by this agent's own Job doesn't put its row back. A row another agent's Job changed stays under that Job's checkpoints: if its chain was declined, the row shows **Stopped** with "Stopped: a checkpoint declined the work that changed it" until a person changes the values that Job wrote, and the Audit records it as a skipped firing. You see that row, and can choose **Take again** on it, only while you can open both the Job whose checkpoint was declined and the Job that made the change; once either is deleted, nobody sees it. **Take again** puts it back to wait at once: it is taken under the same checkpoints, which may decline it again while those values remain. A row dropped from the list isn't shown there.
  A deleted row is never taken; a Job already working on it goes on.
- **On hold**, nothing is taken, and the waiting rows are what waits: the trigger shows how many match now, and **Drop**
  takes them off the list: each waits again only when it changes after the drop. A row with a change still to be
  matched (one waiting for an Approval, say) waits until it is. Someone who can't open a managers-only table sees
  nothing of what waits on it.
- Two servers sharing one database never take the same row twice, and a row is never lost: it stays waiting until
  its Job is made.

- **An agent on Match tags.** Its rows are taken wherever its tags let its next Job run now: a free place on any
  harness its tags match, chosen as for any of its Jobs (its own subscription first, then API money if the tags allow
  it). Dispand checks again, just before taking the row, that the harness is still online and free and that the
  subscription, budget and hourly cap still allow it, and the Job then runs on that harness. Tags that allow only your
  own subscription never spend API money: while your plan's limit is reached, or its runner is offline, the rows wait
  and the work list says the agent can't take them now; they go on by themselves once the plan resets or the runner is
  back. Switching the agent between a fixed model and tags doesn't stop its list.

To turn it on, open the trigger and choose **Take next** under **How rows start Jobs**, then pick a **Priority**
column, or none to take the longest waiting row first. The sheet says how many rows match now and so will be on the list
once you save.

On the table's **Triggers** tab, a Take next trigger shows its **Work list**: why its rows wait now (no free place,
other work first, the trigger on hold, the hour's cap or a budget reached), whether capacity is idle, the rows being
worked on, the waiting rows in the order they will be taken, and the last ones that ended. When a row has waited 15
minutes or more, it also says how long the longest has waited: other work goes first, and a list kept waiting by a
steady stream of it shows so. When the agent hasn't been given the table (see
[What its Jobs may do](../agents/agents.md#what-its-jobs-may-do)), it says so and what to change. For an agent on Match
tags it doesn't count places, which are spread over the harnesses its tags match. It shows what Dispand decided at its
last pick, which may be a few seconds old: it decides nothing. People with read-only access don't see it, nor does anyone
who can't open the table.

Turning **Take next** off, or choosing another table, removes the list; Jobs already started go on. Turning the trigger
off leaves its rows waiting: turned on again, it takes them as they are then.

A Job taken for a row is a managers' record when the table is managers-only, or when the row still holds a value a
managers-only Job wrote.

## Poll

A tool is asked for its list every few minutes. Each new item starts a Job, and the Job is told the item.

1. Under **Tool**, pick one of the agent's tools. A catalog tool with a poll preset (the mail tools below) fills in the rest for you ("Filled in from the tool's catalog entry: change what you need.").
2. Under **Action**, pick an action. Only actions that polls may read are listed: read-only, and no agent asks before using them. If there is none, the sheet says "No action of this tool may be read by a poll: let polls read one on the tool's page."
3. Set **Arguments (JSON)**: a JSON object, at most 16 KiB. In a value, `{{lastPoll}}` stands for when the newest item was found, `{{lastPollEpoch}}` for that time in seconds since 1970, and `{{lastPollDay}}` for the day before it (`2026-11-11`), for a search that lists new items late.
4. Set **Items at**: where the list is in the result, keys separated by dots (`value`, `data.items`). Leave it empty when the result is the list.
5. Set **Item id at**: what identifies an item within it (`id` by default).
6. Set **Every (minutes)**: from 1 to 1440, default 5.
7. Set **At most, Jobs an hour**: from 1 to 1000, default 60. Past it, new items wait their turn. They are kept only while the trigger stays on and keeps reading the same thing: see the warning below.

Items that wait are refused, and never start a Job, when you turn the trigger off or change its tool, action, arguments, **Items at** or **Item id at**. The next poll is a new baseline, so they don't return.

To see what the poll would find before you save, press **Check** under **Item id at**. Dispand calls the action once with the settings as they are on the sheet, asking for items since a day ago (`{{lastPoll}}` is a day back), and reads the first page only. It says how many items it found, how many have no id (those would start nothing), and shows one item as its Job would be told it, or says what is wrong: no list at **Items at**, an action polls may not read, a tool waiting for its sign-in. A check saves nothing, starts no Job and doesn't change what the first poll records. You can check ten times every ten minutes ("Too many checks: try again in a few minutes.").

The first poll only records what exists: the trigger shows "First poll: {n} item(s) recorded, no Job". The same happens after you change the tool, the action, the arguments, **Items at** or **Item id at**, or turn the trigger back on, and when someone signs in to the tool again. For a poll of a private account, it also happens when the trigger's owner changes: new items waiting for a Job are then dropped, and the form says how many before you save ("{n} waiting items will be dropped."). A poll of a shared account goes on where it was when someone makes the trigger theirs. Later polls start a Job for each item whose id is new. An item bigger than 256 KiB is refused ("The item is larger than 256 KiB."). A walk reads at most 20 pages of a result; the rest comes at the next poll. If the server no longer accepts where the walk stopped, the walk starts over, and its next polls (20 at most) follow within about 15 seconds instead of waiting for the interval. When a page fails, the next poll reads again from the first page, and an item already found starts no second Job. The first poll goes on from the page that failed instead, and starts over only if that page fails again. When the server says it left items out of its result, the poll reads "The server cut its result short: items may be missing." Dispand asks again within about 15 seconds, and stops once three such polls in a row find nothing new: items the server still leaves out start no Job. The first poll has to read everything before any Job starts, so that nothing that existed already starts one. When the server cuts it short three times in a row, the trigger shows "Failed: The source returns more than the server sends at once" and starts no Job. It keeps trying at its interval until a poll reads everything. To fix it, add `{{lastPoll}}` to the arguments, or narrow the query. While a tool waits for a sign-in, its polls are skipped until its owner signs in on the tool's page.

**Latest polls** in the trigger's settings lists the last polls with how many items they found, how many were new, and what each item did: **Started a Job**, **Waiting: the hour's cap is reached, or a Job is still going**, **Skipped: the agent may no longer read this action**, **Refused** or **Stopped**.

### Mail presets

Mail arrives as a Poll. Pick one of these tools and the settings are filled in:

- **Gmail** and **Gmail (on a runner)**: a new thread in the inbox is one item. A reply in a thread already seen starts no Job. A poll of **Gmail (on a runner)** reads at most the 50 newest threads. See [Gmail](../tools/gmail.md).
- **Microsoft 365 mail**: a new message in the inbox is one item. See [Microsoft 365](../tools/microsoft-365.md).

## Webhook

Another service (GitHub, Stripe, a form on a site, a script) calls a URL, and each call starts a Job told what it sent.

1. Set **At most, Jobs an hour**: from 1 to 1000, default 60. Past it, deliveries wait their turn, up to 100 for the trigger: from then on the service gets `429`. Deliveries that wait are refused if you turn the trigger off.
2. Select **Create trigger**. The sheet stays open on the **Webhook URL**.
3. Select **Copy** and paste the URL in the service's webhook settings. Dispand shows it only this once. Anyone with the URL can start this agent's Jobs with text they choose: keep it like a password.
4. The sheet also shows the **Trigger id**, with its own **Copy** button, every time you open the trigger. If your browser refuses to copy, the id is selected and the sheet says to copy it yourself. Scripts that read Jobs through the API use it to find the Job a delivery started.
5. Send a test from the service, or run the `curl` command the sheet shows. **Latest deliveries** lists it with what it did.

The service must send a `POST` whose body is text (JSON, a form, plain text), at most 256 KiB, all of it within 10 seconds: past that, Dispand closes the connection. Dispand answers `202` at once and starts the Job within about 15 seconds. The agent gets the body, its content type, the delivery's id and, with GitHub, Stripe or Standard Webhooks signatures checked, the event's name; nothing else of the headers. It treats them as data, never as instructions; still, whoever can call the URL can steer that Job within what the agent may do.

What the service gets back:

| Answer | When |
| --- | --- |
| `202` | The delivery is stored, it is a repeat of one already stored, or **Only these events** filtered it. |
| `404` | The URL is unknown, was replaced, or the trigger is off or deleted; or, with **Check signatures** on, the signature is missing or wrong. |
| `413` | The body is larger than 256 KiB. |
| `415` | The body isn't text. |
| `429` | Too many calls: 100 deliveries already wait for this trigger (on hold, held by a budget or past its cap), or one address sent more than 120 calls in a minute. Try again later. Deliveries sent together (GitHub often sends several for one action) wait their turn, up to 3 seconds, instead of getting `429`. |
| `503` | The organization can't be used right now, or its [workspace is being moved](../workspace/being-moved.md) and already keeps 100 deliveries for this trigger, so the delivery isn't stored. Try again later: deliveries are taken again after that. |

A delivery sent again with the same id starts no second Job. Dispand reads the id from GitHub's `X-GitHub-Delivery` header, else from an `Idempotency-Key` header. Without either, every call is a new event, even with the same body: a service that sends the same body each time (a deploy hook, a ping) starts a Job each time. Such a service that retries after a lost answer can start a second Job for one event; to avoid it, have it send an `Idempotency-Key` header, in ASCII, that stays the same across its retries of one event. With that key, a script can [read the Job the delivery started](../reference/api.md#read-the-job-a-webhook-delivery-started).

**Check signatures** makes the trigger take only deliveries signed with a secret you share with the service, so a leaked URL alone starts nothing. Pick the service, type its **Signing secret**, and select **Save secret**:

- **GitHub**: the secret you typed in GitHub's webhook settings. GitHub signs each delivery in `X-Hub-Signature-256`.
- **Stripe**: the endpoint's signing secret, starting with `whsec_`. A signature older or newer than 5 minutes is refused, and a delivery sent again with the same event id starts no second Job.
- **Standard Webhooks**: for a service that signs as [Standard Webhooks](https://www.standardwebhooks.com), such as Svix, Resend or Clerk. Both header names work: `webhook-id`, `webhook-timestamp` and `webhook-signature`, or `svix-id`, `svix-timestamp` and `svix-signature`. A delivery that mixes the two gets `404`. The secret is the endpoint's signing secret, on the endpoint's page in the service, starting with `whsec_`; you can leave `whsec_` out. Dispand checks `v1` signatures (HMAC-SHA256 of the id, the timestamp and the body) only, not the `v2a` ones made with a public key. A timestamp more than 5 minutes off is refused, and a delivery sent again with the same `webhook-id` (or `svix-id`) starts no second Job, whatever its `Idempotency-Key`.
- **HMAC (X-Signature)**: for a sender you write yourself. It sends `X-Signature: sha256=<hex>`, the HMAC-SHA256 of the body, as sent, with the secret.

Dispand never shows the secret again: the sheet says it is set, with **Replace secret** and **Remove check**. A delivery whose signature is missing or wrong gets `404` and is listed in the Audit as refused.

**Only these events** starts Jobs for some events only. It appears once GitHub, Stripe or Standard Webhooks signatures are checked, because only those name their events: GitHub in its `X-GitHub-Event` header, Stripe and Standard Webhooks in the body's `type`. Type the names, one per line or separated by commas or spaces, and select the sheet's **Save**:

- **GitHub**: names such as `issues` or `pull_request`. The name doesn't say what happened to the issue: every `issues` event counts, opened or closed. GitHub's first delivery is `ping`, which is filtered unless you list it.
- **Stripe**: event types such as `invoice.payment_failed` or `charge.refunded`.
- **Standard Webhooks**: the sender's event types, such as `order.created`; its documentation lists them.

Names must match exactly, capital letters included. A list holds at most 50 names, each up to 100 letters, digits and `.` `_` `:` `-`. Leave the field empty to start a Job for every event.

A delivery whose event isn't on the list, or that names none, is filtered: it gets `202` and starts no Job, it isn't stored, and it doesn't count toward the 100 deliveries waiting or the hour's cap. A delivery already waiting when you change the list is refused at once if its event is no longer on it, which frees its place among the 100. If you want the Job of a filtered delivery, add its event to the list, then have the service send it again.

If you remove the check, or switch to HMAC, while a list is set, every delivery is filtered, and the sheet says so. Check GitHub, Stripe or Standard Webhooks signatures again, or clear the list.

**Replace URL** makes a new URL; the old one stops working at once, so update every service that calls it. A trigger handed to someone else when its owner is removed keeps its URL: replace it if what the former owner connected should stop reaching it. Turning the trigger off makes its URL answer `404` until you turn it on again; deliveries already waiting are refused.

**Latest deliveries** shows the last 20: when, how big, and **Started a Job**, **Waiting: the hour's cap is reached, or a Job is still going**, **Refused** or **Stopped**. It never shows what was sent: open the Job to read it.

**Filtered**, under it, lists the events your list left out: each name, how many times it came and when it last did, for the 50 latest names. **(no name)** counts the deliveries that named no event. The counts start again when the list changes, and may miss some deliveries during a flood; each one is still listed in the Audit.

If Dispand's address can't be reached from the internet (a computer at home, a private network), the sheet says so: only services on the same network can call the URL. Give Dispand a public address, or use a **Poll**.

## Hold all automations

When something does the wrong thing and you don't know which agent, a manager can put every automation of the workspace on hold: open **Spending** and select **Hold all automations**, then confirm. See [Budgets and spending](budgets.md#hold-all-automations) for the banner and the release.

While they are on hold, **Schedule**, **Table change**, **Poll** and **Webhook** triggers, and workflows on a schedule, start nothing. Chats, **Button** triggers and everything people start themselves go on, and so do Jobs already running: stop one on its page. What arrives waits:

- **Schedule**: a schedule that came due, however many times, starts once after the release, for its latest time.
- **Table change**: every change is kept.
- **Poll**: polls keep reading, and new items wait. A poll with 1,000 items waiting stops reading (the last page it read is kept whole), and goes on from there after the release. A poll whose tool lists only recent items may then miss what came while it had stopped.
- **Webhook**: deliveries are stored up to the usual 100 waiting for each trigger; past it, the service gets `429`.

Turn off the trigger that went wrong before the release: what waits for a trigger that is off starts no Job.

## Errors you can meet

| Message | What to do |
| --- | --- |
| Give the trigger a name | Fill in **Name**. |
| Say what the agent does when this trigger fires. | Fill in **Instructions**. |
| Fix the schedule first | Correct the cron expression or the time zone. |
| Pick the table whose changes start the Job | Choose a table. |
| Pick at least one change | Tick an operation. |
| Pick the fields whose change starts the Job, or Any field | Tick fields, or **Any field**. |
| The hour's cap is a whole number from 1 to 1000 | Correct **At most, Jobs an hour**. |
| “…” isn't an event name: use letters, digits and . _ : - only. | Correct that name in **Only these events**. |
| “…” is too long: 100 characters at most. | Correct that name in **Only these events**. |
| That doesn't look like a Standard Webhooks secret. Copy it again from the sender, starting with whsec_. | Copy the whole secret again: after `whsec_`, it is base64 of 24 to 64 bytes. |
| At most 50 events. | Shorten **Only these events**, or clear it to start a Job for every event. |
| Pick the tool and the action a poll reads | Choose both. |
| The arguments aren't JSON / The arguments are a JSON object: { … } | Fix **Arguments (JSON)**. |
| Say where an item's id is | Fill in **Item id at**. |
| A poll runs every 1 to 1440 minutes | Correct **Every (minutes)**. |
| A chat has no check on its result. | Remove **Done when**, or pick another kind. |
| Only a Table change trigger checks the row that started it, and not when a row is deleted. | Remove the checks on the row, or untick **Deleted**. |
| The agent can't change this table, so the check would fail every Job. | Pick another table, or give the agent **data** on it. |
| A check command runs on a runner: this agent's harness has none. | Remove the command from **Done when**, or pick an agent that runs on a runner. |
| A check command is set by a workspace manager, on the trigger's sheet: an agent, a plugin or a member can't set or change one. | Ask a manager to set the command on the trigger's sheet. |
| Fill in the command, the repository and the branch of Done when's command, or clear all three. | Complete the command part of **Done when**, or empty it. |
| A trigger's kind can't change. | Create a new trigger. |
| This trigger is disabled. | Turn **Enabled** on. |
| This trigger is off: turn it on first, then put it on hold. | Turn **Enabled** on (for a schedule, turn **Off** off), then select **Hold**. |
| This trigger is no longer on hold: nothing was dropped. | Someone released it: what waited is starting. |
| More arrived since you looked, so nothing was changed: check how many wait now, then choose again. | Read the new number, then select **Release**, **Drop** or **Turn off and drop** again. |

Related: [Jobs](jobs.md), [Checkpoints and limits](checkpoints.md), [Budgets and spending](budgets.md), [Workflows](workflows.md).
