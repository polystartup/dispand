---
title: Who has access
description: Private, Workspace or Custom on pages, agents and triggers, who changes it, what the dialog warns about, why a save is refused, and what overseers see.
---

Each page, agent and trigger says who has access to it. This page explains the settings, who can change them, and what happens when you do.

## The settings

- **Private**: only its owner opens it. Nobody else sees it in their lists.
- **Workspace**: everyone in the workspace can open and edit it. Read-only people can open it, and never change it.
- **Custom**: only the people and teams on its list open it, each as the list says: **Can view**, **Can edit** or **Can manage access**. Its owner is always on it. Read-only people can view at most ("Read-only: can view at most").

A page's header says which one it has, and its owner: "Who has access: Workspace" and "Owner: Ada", on a built page as on a widget page (on a phone, a built page leaves it to the list of pages, below). Read-only people don't see that line. The list of pages shows it after each name too ("Widgets · Private").

## Pages

- A page an agent built starts as **Workspace**. Its owner is the person whose Job built it.
- A widget page you make starts as **Private**, and you are its owner.

On **Workspace**, everyone in the workspace can open and edit the page: rename it, add or remove widgets, restore a version, delete it. Someone who can only view a page sees none of that: no **Add widget** or **Edit**, and the page menu holds only **Pin to sidebar** (or **Unpin**).

## Workflows

A workflow you make starts as **Workspace**, and you are its owner. On **Workspace**, every member lists, runs and changes it, and reads its runs.

A workflow's page says who has access under its name, **Who has access: Workspace** and its owner, with **Change** to whoever manages its access. The list of workflows shows **Private** after a Private one's name, and **Custom** after a Custom one's.

On **Custom**, its owner and the people and teams on its list open it, each at their level: **Can view** lists, opens and runs it and reads its runs (its page shows its steps, marked **View only**, and changes nothing), **Can edit** changes it too, and **Can manage** also changes who has access. Its steps may use only agents everyone in the workspace can open: one on its owner's private agent stays **Private**. Each run keeps it as a limit, so once the list narrows, its runs are read only by people who can still open it, even runs started while the list named everyone. Anyone it leaves out sees **A restricted workflow** in place of its name. Its schedule is set as on **Workspace**, and keeps starting runs if its owner leaves.

People who oversee private items see that another person's Private or Custom workflow they can't open exists, whose it is and when it was made, never its name, and may stop its runs or delete it. They find these under the list of workflows, as **Private workflow, Ada's** or **Restricted workflow, Ada's** with when it was made, with **Stop its runs** while a run is going, and **Delete**. Audit records each deletion of a workflow, and who made it, never its name. A Private workflow whose owner can no longer open the workspace starts nothing on its schedule until they are back. A workspace archive keeps who opens each workflow, a deleted one too: restored, a Private workflow stays Private.

## Agents and triggers

Agents and triggers take the same three settings. On **Custom**, **Can use** opens and uses one: chat with the agent, start the trigger, read its settings. **Can edit** also changes it. **Can manage access** also changes its list, takes it over and deletes it. Someone who can only view reads the form without changing it: "You can use this agent and read its settings. To change them, ask its owner for Can edit." (for a trigger, "You can start this trigger and read its settings. To change them, ask its owner for Can edit.").

- A list can't name a Read-only person: the save is refused. A team on the list may hold Read-only people; they get nothing from it.
- [Stem](../agents/stem.md), an agent or trigger from a plugin, and a chat's trigger never take **Custom**, and the dialog says why. A trigger that isn't a person's takes only **Workspace**.
- A chat with a Custom agent is your own and private. The Jobs of its other triggers, and those of a Custom trigger, are read by whoever can open the agent and the trigger.
- Opening a private agent to a list says what the people on it will read, its memory included, before you save (see [Change who has access](../agents/agents.md#change-who-has-access)).
- Only the owner of a trigger that uses their private account changes its list.
- **Duplicate** and **Make a private copy** start the copy **Private** to you, without the list.
- [Audit](audit.md) and Spending record a Custom one as "A restricted agent" or "A restricted trigger", without its name.

## What an agent reaches

An agent works with what everyone in the workspace can open. A Private or Custom agent, page or workflow, or a Private skill, reaches it only by name, even one its person can open:

- its own agent, and an agent it names to consult (on **Auto**, it consults only agents everyone can open);
- an agent, page or workflow it made in the same conversation;
- the page or workflow it started from: a page's code or its request for a change, a workflow's step;
- a skill its agent carries, one you invoked in the conversation, one it read there, or one it made there.

Anything else stays out of its lists and searches, and asked for one, it answers "I can't open that from here. Ask Stem." To let it reach one, name the agent on its consult list, or open the item to everyone in the workspace. [Stem](../agents/stem.md), in your own chat with it, reaches all you can open.

## Who can change it

Only a page's owner changes who has access to it. On an agent or a trigger, whoever can manage its access does. They see **Change** in the page's header, next to the owner. Everyone else sees the setting without **Change**.

When a Workspace page's owner can no longer open the workspace, the organization's owner changes it instead.

## Change who has access

1. Open the page and select **Change** in its header.
2. Choose **Private**, **Workspace** or **Custom**.
3. On **Custom**, select **Add a person or a team**, pick them, then choose what each can do. **Everyone in** the workspace is one of the choices, and so are the built-in teams: **Managers** and **Members** cover whoever has that role when the page is opened, **Admins** whoever is in it. Any other team covers whoever is in it then.
4. Select **Save access**.

Before you save, the dialog says what the change does:

- who will lose access, by name, up to five names and then a count ("Ana Diaz and 3 others will lose access."); when the list names Managers, Members or Admins, before or after, only the count ("3 people will lose access."), since who is in those follows the roles;
- "You won’t be able to change this again." when the change takes that right from you.

Save stays unavailable until the dialog has checked the change. If it can't check, it says "Couldn’t check what this change does." and you can try again.

When the dialog changes two items at once, such as an agent and the trigger that starts it, the button that saves both stays unavailable while the first one's change is still refused, even if the second one's check passes. Choose another setting for the first, or cancel.

If someone else changed the page's access while the dialog was open, the save stops with "Access was changed by someone else. Check it and save again." The dialog shows the access as it is now.

## Why a save is refused

A page works only for people who can open everything it uses: the triggers its forms start, and the agents and triggers its buttons press or switch. Making a page **Workspace**, or adding people to its list, is refused when some of the people it lets in can't open one of them, for example a Private trigger. Nothing is saved.

The dialog then names who is short and what they can't open: "Some people who can view this page can’t open Refund trigger", and says "Nothing was saved." Open that item to them first, or keep the page **Private**.

People whom a built-in team on the list lets in, such as **Managers**, are counted, never named: "2 people through a built-in team." The list doesn't show who is in those teams. The way out then offers to open the item to that team.

For the same reason, a form that starts a trigger some people in the workspace can't open can't be added to a Workspace page.

## People who oversee private items

People with **Oversee private items** (see [People and roles](people.md#teams-and-permissions)) see under the list of pages that another person's Private or Custom page they aren't on exists: "Private page, Ada's" ("Restricted page, Ada's" for a Custom one), whether an agent built it or it holds widgets, and when it was made ("Widgets · Made Dec 1, 2026"). They never see its name or what is in it, and can't open it. They can delete it: **Delete**, then confirm "Delete Ada's private page?" ("Delete Ada's restricted page?"). [Audit](audit.md) records "Page deleted" without the page's name. Other people's private skills are listed by owner and date alone (see [Private skills](../tools/skills.md#private-skills)).

In a workspace [loaded from a copy](export.md#who-comes-with-it): Until its owner accepts the invitation, a Custom item belongs to the person who loaded the copy.

When a person is purged, their Private pages and Private skills go with them. Their Workspace and Custom pages stay, with "No owner" (a Custom one still opens to whom its list names), and so do the widgets they added (see [Delete and restore people](people.md#delete-and-restore-people)).

## Related pages

- [Pages](../data/pages.md)
- [People and roles](people.md)
