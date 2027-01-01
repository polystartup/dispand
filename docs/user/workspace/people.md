---
title: People and roles
description: Who can do what in a workspace, how to invite people, remove their access, delete them and hand over ownership.
sidebar:
  order: 1
---

An organization holds people, and each workspace gives them a role. This page covers the roles, how to invite someone, and how to remove, delete, restore or replace people.

## Roles

| Role | Held | What it can do |
| --- | --- | --- |
| **Organization owner** | Once per organization | Everything, in every workspace of the organization. Needs no workspace role: the owner "Has every right in every workspace." |
| **Workspace manager** | Per workspace | Everything a member can, plus: invite people to the workspace and revoke invitations, remove someone's access to it, see who has two-factor sign-in on, see **Audit**, **People** and **System**, hold all automations, and change budgets, limits per Job, prices and the time zone, tools, plugins, runners, harnesses and strict permissions. |
| **Workspace member** | Per workspace | Use agents and chats, create and edit agents, work with tables, pages, memory and the Inbox, and read **Spending**. Members don't see **Audit** or **System** in the account menu. They see **People**, which shows them [Teams and permissions](#teams-and-permissions) alone, unless a team gives them a permission such as **Invite and remove people**. |
| **Read-only** | Per workspace | Read **Data** (tables, their rows and their files) and **Pages**, and nothing else. A Read-only person can't change anything, has no agents, conversations, **Inbox** or notifications, and is never asked a question or for an approval: see [Change someone's role](#change-someones-role-admins) for what already waits for them. They can't connect AI apps. In **Your profile** they keep their password and two-factor sign-in, and their language and theme. |

Only the organization owner can:

- give, change or take a workspace role in any workspace, remove someone from the organization, delete someone and make someone the owner (the **Organization members** section);
- turn a member's two-factor sign-in off;
- restore deleted people (**Deleted people**);
- set [Data retention](retention.md);
- download an encrypted copy of the workspace, load one, and release a workspace exported to move ([Export a workspace](export.md));
- set the files quota (the account menu, then **Harnesses**, then the **Harnesses** tab, section **Files**: see [Files](../data/files.md#set-the-files-quota)).

:::hosted
The owner alone also invites one person to several workspaces at once, creates workspaces and manages **Billing**. See [Organizations and workspaces](organizations.md) and [Plans and billing](billing.md).
:::

An agent's Job has the rights of the person it acts for, checked at each call. A Job you start by hand acts for you: it has a manager's rights only while you manage the workspace. A Job that a schedule, a poll, a table change, a consult or a page starts has a member's rights only. No Job can do what only the organization owner can, and a change that needs a proposal still needs one.

:::note
Each organization has exactly one owner. Deleting or removing the owner isn't possible: hand the ownership over first.
:::

## Open the People page

Open the account menu at the bottom of the sidebar, then **People**. Only managers and the owner see it. The page acts on the workspace open in this tab: to manage another workspace, switch to it first.

The page lists the people of the workspace with their role (**Organization owner**, **Workspace manager**, **Workspace member** or **Read-only**) and whether each has [two-factor sign-in](account.md#two-factor-sign-in) on (**Two-factor sign-in**: "On" or "—"), then **Pending invitations**. The owner also sees the sections **Organization members**, **Deleted people**, **Data retention** and **Move this workspace** below.

## Invite someone

1. On **People**, under **Pending invitations**, choose **Invite person**.
2. Enter the **Email address** (up to 254 characters) and pick the **Role**: **Manager** ("Changes settings, people and spending."), **Member** ("Makes and changes agents, tables, triggers and pages.") or **Read-only** ("Can read tables, their files and pages. Can't change anything. Gets no questions or approvals."). Whoever may invite a manager or a member may invite a Read-only person, under the same rules.
3. Choose **Create link**.
4. In **Share the invitation link**, choose **Copy link** and give the link to the person yourself. Check first that you are speaking to the right person: anyone holding the link can use it. Choose **Done**.

The link is your Dispand's address followed by `/invitation#` and a token. Facts to know:

- An invitation expires after 7 days. The row under **Pending invitations** shows the role and the expiry date.
- A self-hosted install sends no e-mail for an invitation: you hand the link over.
- Where an install does send invitations by e-mail, the dialog says so before you create the invitation ("Dispand e-mails the link to this address as soon as you create it: check the address first."), the button reads **Create and send link**, and the dialog then says how the e-mail went:
  - "Invitation sent to ... It works for 7 days.": the link stays below in case you want to give it yourself too.
  - "The invitation is ready, but the e-mail didn't go. Give them this link yourself."
  - "Today's limit on invitation e-mails is reached, so no e-mail went. Give them this link yourself."
- Whoever reads the mailbox you typed can use an invitation sent there: check the address before you create the invitation.
- The link is shown once. If you lose it, create a new one: a new link replaces any pending invitation for the same address.
- Choose **Revoke** on a row to cancel an invitation.
- An invitation stops working if the person who made it no longer manages the workspace.

:::hosted
If you are the owner and the organization has several workspaces, the dialog has **Workspaces and roles** in place of **Role**: choose **Not invited**, **Workspace member**, **Workspace manager** or **Read-only** for each workspace, and one link covers them all. Until you choose a role in at least one, the dialog says "Choose a role in at least one workspace." A new link replaces the pending invitation only in the workspaces you select: the old link keeps working for the others until you revoke its row in each of those workspaces.
:::

### What the invited person does

A person invited as Read-only sees "You're invited as Read-only: you can read Data and Pages." They open on **Data**, and their sidebar holds **Data** and **Pages** only. Their account menu also leads to **Connected apps**, where they see and revoke the access tokens they made before. A link to anything else says "Read-only access opens Data and Pages only." with **Go to Data**.

The person opens the link. Before they accept, the page shows who invited them, the organization, the workspace and the role. The account they sign in with must use the address you invited: with another address the page says "Invitation unavailable." and offers **Switch account**.

:::self-hosted
- **They already have an account:** the invitation page shows a sign-in form. They enter their **Email** and **Password**, choose **Sign in**, review the invitation, then choose **Accept invitation**.
- **They have no account:** they choose **Create an account**, enter their e-mail address and choose **Review invitation**, then enter a **Name** and a **Password** (8 to 128 characters) and choose **Create account and accept**. Dispand signs them in.

When your install offers an [identity provider](../self-hosting/configuration.md#sign-in-with-an-identity-provider), the page also shows **Continue with Acme ID** (with your provider's name) below that form. The person signs in there and comes back to the same form with the invited address, and their name filled in if the provider gave one. They still choose a password. **Create account and accept** then creates the account with the provider already linked, so both sign them in. The provider must give the invited address, marked verified. They have 5 minutes to sign in at the provider, and 30 minutes in all to finish.

Only an invitation made by the organization owner can create an account. A new person who opens a manager's invitation gets "Invitation unavailable." when they choose **Review invitation**: ask the owner to create the invitation instead. Self-hosted Dispand has no public sign-up and sends no e-mail: after the first owner, everyone joins through an invitation.
:::

:::hosted
- **They already have an account:** the link takes them to the sign-in page. Once signed in, they come back to the invitation and choose **Accept invitation**.
- **They have no account:** on app.dispand.com, invitations never create accounts, whoever made them. On the sign-in page the person chooses **Create an account**, enters their e-mail address, opens the e-mail that Dispand sends (the link is valid 24 hours) and sets a name and a password. They then land back on the invitation and accept it. They get no organization of their own, because an invitation was addressed to them.

The person needs no subscription of their own to accept, but the inviting organization needs an active one: otherwise the invitation page says "This organization has no active subscription".
:::

Accepting gives the organization membership and every workspace role of the invitation at once. A role the person already holds in a workspace stays as it is: accepting never changes it, and the invitation says "You already have the ... role here and keep it."

Messages the person may meet:

| Message | Meaning |
| --- | --- |
| This invitation link is incomplete. Ask for a new link. | The link was cut when copied. Create a new one. |
| Invitation unavailable. | It expired, was revoked or already used, was made for another address, or its inviter no longer manages the workspace. Create a new one. |
| Acme ID didn't confirm you@example.com, the address this invitation is for. Use your password below, or another Acme ID account. | The provider gave another address, gave none, or didn't mark it verified. No account was created. |
| Continuing with Acme ID didn't finish. Try again, or use your password below. | The provider refused, the sign-in there wasn't completed, or it took more than 5 minutes. |
| you@example.com already has a Dispand account. Sign in to accept the invitation. | An account with the invited address exists. Sign in with its password. |
| This Acme ID account already signs in to another Dispand account. Choose Create an account to use a password, or another Acme ID account. | One provider account signs in to one Dispand account only. No account was created. |
| This step with the provider ended. Open your invitation link again. | More than 30 minutes passed, or the page was opened in another browser. After 10 minutes you may see the sign-in page instead: open your invitation link again. |
| You're signed in, but you aren't assigned to any workspace. | They have an account but no workspace role yet. The screen shows the owner's name and e-mail to ask. |

## Remove someone's access to a workspace

A manager or the owner can take someone out of the workspace.

1. On **People**, find the person and choose **Remove access**. The organization owner's row has no such button.
2. Confirm "Remove ...’s workspace access?".

The person loses their role in this workspace. Pending invitations to or from them in this workspace are deleted, and the personal subscriptions they enrolled on this workspace's runners end. The accounts they connected for themselves on its tools are disconnected, and Dispand also tries to end each connection at its provider where the provider allows it, unless the same account is still connected somewhere else in Dispand. The provider's own account settings show whether a connection ended there. They stay in the organization and keep any role in other workspaces. Audit records "Workspace access removed".

### What becomes of what they own

When the person owns agents, triggers, schedules or pages, the confirmation also asks who takes them. It counts what they own by kind, never by name: "What ... owns here: 3 agents, 5 triggers, 1 schedule and 2 pages."

- **Hand them to**: choose someone who keeps a role other than Read-only, yourself included, in **Choose a person**. Nobody is chosen at first, and the button says "Choose who takes the items" until you pick someone. The new owner gets every item. Automations run on the workspace's model key until the new owner chooses their own subscription. Private items stay private, now to them, and items on a list (**Custom**) keep their list.
- **Delete the private items, take the rest**: their private agents, triggers, workflows and pages are deleted and you take the other items. Their agents, triggers, workflows and pages on a list (**Custom**) come to you with their lists, so nothing stays with someone who has left. This can't be undone.

Only someone who oversees private items sees the second choice, and only they hand over private items. Without that permission you still remove the person: you hand over the other items, and the confirmation says how many private items stay with them, closed and stopped. A private page stays theirs to open, closed to everyone else. An item on a list stays open to its list, and the organization's owner manages it until someone who oversees private items hands it over or deletes it. An item that uses a table only managers open, or a page that shows one, stays with the person unless a manager removes them. Afterwards the page says what stayed, and why: "1 private agent and 2 private triggers stayed with ..., closed and stopped." for private items, "1 trigger stayed with .... It uses a table only managers open, so a manager must take it over." for the others. When you have only one choice, the dialog shows just **Hand them to** and its list.

The confirmation also says when some of their triggers use their own accounts: those wait until the new owner connects theirs (you, when you delete the private items and take the rest). If they have private conversations, it says that these stop and stay closed. Their Private runners and harnesses are never handed over, since they serve only their own work: the confirmation counts them and says they end for good, for example "Pat’s 1 Private runner and 1 Private harness only serve Pat’s own work, so they are removed for good: the runner is unpaired and the key deleted. They don’t come back if Pat does." Their runners are unpaired; their harnesses are deleted, or keep only their settings, without the key, while an agent still names them. If what they own can't be loaded, you can still remove them: their items stay as they are, but their Private runners and harnesses still end for good, and the confirmation says so.

## Turn off a member's two-factor sign-in

When a member has lost their phone and their backup codes, the organization owner lets them back in. Managers can't.

1. Make sure it is them asking: call them, or see them in person.
2. On **People**, find the person and choose **Turn off two-factor sign-in**. Only a member with it on has this button. Your own row never does, nor does someone who belongs to another organization too.
3. Confirm **Turn off two-factor sign-in**.

The person signs in with their password only until they turn it on again. Audit records "Two-factor sign-in turned off".

Someone who belongs to another organization too uses the same account there, so you can't lower its protection: they sign in with a backup code.

:::self-hosted
Without one, whoever runs the server resets their password with the setup code: see [Your account](account.md#what-an-account-cant-do).
:::

## Change someone's role (Admins)

Admins can change people's roles. An Admin (the organization owner is always one) changes the role of a person who already has one in the workspace from their row on **People**, with the selector **Role for ...**: **Manager**, **Member** or **Read-only**. Choose **Change role** to save the role you picked. The owner's own row has no selector, and putting someone in a workspace stays the owner's (**Organization members**). Audit records "Workspace access given" with who changed it.

An Admin may change their own role, and stays an Admin as a Manager or a Member. Making yourself **Read-only** asks first, "Make yourself Read-only?": you leave Admins, and only another Admin or the organization owner can give your role back. It also asks who takes what you own. Choose **Make me Read-only**, or **Keep my role**.

Making someone **Read-only** asks first: "Make ... Read-only?" They lose access to agents, conversations and the Inbox, their AI-app connections stop, and the accounts they connected for themselves on its tools end, and Dispand tries to end them at the provider too, as when their workspace access is removed. It asks who takes what they own, as when their access is removed ([What becomes of what they own](#what-becomes-of-what-they-own)). Their Private runners and harnesses are kept, not deleted: they show **Paused** and serve nothing until the person has a role other than Read-only again, and the confirmation says so. Choose **Make Read-only**, or **Keep ...** to leave the role as it is. Once it is saved, the page says "... is now Read-only.", or "... is now ..." for another role.

What waits for a person made Read-only goes where it would if they left the workspace:

- **In their own chats:** the conversation stops, and the Questions and Approvals waiting in it expire. Nobody else gets them, except the Approval of a checkpoint, which goes on as one outside a chat does.
- **Outside a chat, an Approval** goes on to the agent's creator, or to the organization owner when the creator can't open the workspace.
- **Outside a chat, a Question** goes on to the agent's creator, then to the organization owner, while the agent's **May escalate** isn't **Disabled**. Otherwise the agent is told to decide without an answer. See [When agents ask agents or people](../agents/asking.md).

## When your role changes while you are signed in

If an Admin changes your role in a workspace while you have it open, the page stays as it is, with anything you were typing, and a notice stays at the top until you choose **Reload**:

- A change you made was refused because your role became Read-only: "Your role in ... changed to Read-only. Your last change was not saved."
- In any other case: "Your role in ... changed. Reload to see what you can do now."

The page learns of a new role when the server refuses something it asks for, or when you open another page. The notice goes away by itself if you get your role back and then open another page. When you hand over the ownership yourself, your new role applies at once, with no notice.

## Organization members (owner only)

The **Organization members** section lists everyone in the organization with the workspaces they have a role in ("No role in any workspace yet." when none).

- **Give a role:** pick a workspace and a role (**Workspace member**, **Workspace manager** or **Read-only**) in the row, then choose **Add to workspace**.
- **Take a role away:** choose **Remove** on the role chip, then confirm "Remove ... from ...?".
- **Remove from organization:** the person loses access to every workspace, and their own account connections end there, and Dispand tries to end them at the provider too, as when their workspace access is removed. Their account and what they made stay. To bring them back, invite them again.
- **Make owner:** the person gets every right in every workspace and you become a member. Only they can give the ownership back. Dispand refuses for an account without a password: "This person's account has no password, so they can't own the organization." The dialog tells you which roles you keep, or that you keep none and lose access to all workspaces until the new owner gives you one. Personal subscriptions and their own account connections of the former owner end in workspaces where they keep no role, and Dispand tries to end those connections at the provider too.
- **Delete:** see below.

Taking a role away, removing someone from the organization and deleting them each ask who takes what they own, as when their workspace access is removed ([What becomes of what they own](#what-becomes-of-what-they-own)). From the organization, the counts cover every workspace they have a role in, and only someone with a role other than Read-only in each of them can take the items.

:::hosted
Billing doesn't move with ownership. When the paying customer's e-mail differs from the new owner's, a checkout or plan change on **Billing** answers "Contact support to transfer billing to your account." See [Plans and billing](billing.md).
:::

## Delete and restore people

**Delete** (owner only) archives a person:

- Sign-in is refused at once, every session of theirs ends and they leave the organization. Their own account connections end, and Dispand tries to end them at the provider too, as when their workspace access is removed.
- What they made stays: rows, agents, shared chats and Audit records.
- Their account and data are deleted for good after the retention period (90 days by default, set in [Data retention](retention.md)).

:::hosted
If the person belongs to another organization too, Dispand refuses with "This person belongs to another organization too." Use **Remove from organization** instead.
:::

Until the date shown under **Deleted people** ("Deleted for good on ..."), choose **Restore**. A restored person is a member of the organization again with no workspace role: give them one in **Organization members**.

After the date, a nightly purge removes the account, memberships, notification devices, the person's Private pages and their unshared conversations. Deleting a person ends their conversations, and their open Approvals with them: nobody else is asked them, and what they held stops. Whatever they made in shared places stays without an author, and Audit shows "A former member". Nothing brings them back.

## Teams and permissions

The **Teams and permissions** section of **People** shows what each team can do, and who is in it. A team is a named group of people of this workspace, for example Finance or Support. The word has nothing to do with Microsoft Teams, which Dispand connects to separately. A person can be in several teams, and has the permissions of all of them. Read-only people have none.

The section is one table: the ten permissions down the side, each with a line saying what it lets someone do, and the teams across:

| Permission | Lets someone |
| --- | --- |
| **Invite and remove people** | Invite people as Member or Read-only, see their e-mail addresses, and remove them. |
| **Manage teams** | Create, rename and delete teams, and choose who is in them. |
| **Read the Audit** | Open and download the [Audit](audit.md). |
| **Set budgets and limits** | Set budgets, limits per Job and prices, and let paused work go on. |
| **Change workspace settings** | Change the workspace's name, strict permissions and the **System** page, and [Stem](../agents/stem.md)'s settings and skills. |
| **Set up tools** | Add a kind of tool, set it up, and remove it. |
| **Install plugins** | Add marketplaces, and install, update and remove plugins. |
| **Manage runners** | Pair, move and revoke runners. |
| **Manage harnesses and model keys** | Change harnesses, their limits and the workspace's model keys. |
| **Oversee private items** | See other people's private agents, triggers and pages, with their owner, and delete them. |

The first four columns are built in:

- **Admins** ("Everything, always") hold every permission, and that can't change. They alone change what a team can do and who is in Admins. The organization's owner is always one of them.
- **Managers** ("Manager role") and **Members** ("Member role") are the people with that role. They start with what each role could do before: Managers every permission, Members none.
- **Read-only** ("Can view, never change") is a role, not a team: it has no permission and nothing to tick.

Custom teams follow, by name. The table's last row, **People**, names the Admins (the organization's owner first, marked "Organization's owner"), says "By role" for Managers, Members and Read-only, and names up to two people of each custom team with how many more.

On a phone, each team is a card that shows its name and what it can do ("Everything", or the permissions it holds). Tap it to see each permission and its people.

### Change what a team can do (Admins)

An Admin sees a box in each cell. Tick or untick it: the change is saved at once, with no **Save** button, and the line under the table says what changed, for example "Saved. Members: Install plugins is now on." If it can't be saved, the box goes back and the line offers **Try again**. Admins' own boxes stay ticked, and Read-only has a dash.

Everyone else reads "Yes" and "No", with the sentence "Only Admins change what a team can do." An Admin who loses that while the page is open is told "Only Admins change what a team can do. Your view is now read-only." and the table turns to "Yes" and "No".

When someone else changes a cell while you have the page open, it changes in place, marked, and the line says "Changed by someone else: …". Every open page follows a change of what you may do at once: a button you were just given appears without a reload, and one you lost goes.

### Change who is in Admins (Admins)

Choose **Change Admins** in the Admins column, tick or untick people, then choose **Save**. The organization's owner is always in and can't be unticked. Read-only people can't be Admins, so they aren't listed, and an Admin made Read-only stops being one. Adding someone doesn't change their role. You may remove yourself: the dialog warns "You won't be able to add yourself back."

### Create, change and delete custom teams

People with **Manage teams** see **New team** and each custom team's actions menu.

- **Create one:** choose **New team**, give a name (80 characters at most, no other team of the workspace has it, and not Admins, Managers, Members or Read-only, which are kept for built-in teams) and optionally a description (500 at most), tick the people, then choose **Create team**. A new team can do nothing until an Admin ticks its boxes. One change, to a team or to Admins, names at most 500 people.
- **Change one:** in the team's actions menu, choose **Edit**, change the name, the description or the people, then choose **Save**. The dialog says what being in the team gives ("People in Finance can: …"). Only someone who holds every permission of the team, or an Admin, can add people to it, themselves included. Otherwise you can remove people but not add any: the others read "Can't add", and the dialog says an Admin can add them. Two people who change the same team at once don't undo each other's additions and removals.
- **Delete one:** in the actions menu, choose **Delete**, then **Delete team**. Its people stay in the workspace, without what the team gave. A page that asks it can no longer ask it.
  A team named in who has access to something can't be deleted until it is taken off those lists. The message names what you can open, and for anything else whose it is, so you can ask them to take the team off.
- **Who is shown:** every member sees the section, with people by name and never their e-mail addresses. The managers' people list also names each person's teams.

A [page](../data/pages.md#pages-that-ask-for-approval) may ask a team to approve a change: each person in it who can answer gets the request, and the first answer settles it. Removing someone from the team, or deleting it, closes what it waits on from them.

A person who leaves the workspace, because a manager removed their access or the organization removed or deleted them, leaves its teams at the same time. Being added back later does not restore their places.

A Read-only person can be in a team, and stays in their teams when made Read-only, but holds none of their permissions. They don't see the section, and change no team.

An agent can propose to create, change or delete a team that has no permissions, and read the teams. It can never change a team that has permissions, the built-in teams, what a team may do or who the Admins are, even through an approved proposal or a page: only a person can, in **Teams and permissions**. A proposal changes nothing until a manager approves it: its card names the team and the people, and the change is made with the approving manager's rights. See [Review a proposal](review-a-proposal.md).

Audit records each team created, changed and deleted, each permission given to or taken from a team, and each person added to or removed from Admins, with who made the change.

## Related pages

- [Your account](account.md): the profile text agents read to decide whether to ask a person.
- [When agents ask agents or people](../agents/asking.md): who an agent may escalate to.
- [Audit](audit.md): every invitation, access change and deletion is recorded.
