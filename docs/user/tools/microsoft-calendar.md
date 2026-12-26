---
title: Microsoft calendar
description: Connect an Outlook.com or Microsoft 365 calendar so agents can read events and find free time. Creating, changing, deleting and answering ask first.
sidebar:
  order: 3
---

The **Microsoft calendar** tool reaches a calendar through Microsoft Graph, called by the Dispand server itself: there is no server to install and no runner. It works with personal Microsoft accounts (Outlook.com, Hotmail, Live) and with work or school accounts (Microsoft 365).

It is a tool of its own, apart from [Microsoft mail](microsoft-mail.md): connecting it asks for the calendar only, and connecting mail never asks for the calendar.

Connect asks **Private or shared?**, with **Private** selected. A private account is your own calendar, which an agent reads only for your own work. Anyone in the workspace whose agents are given a shared account can read the calendar it is connected to. See [Private and shared accounts](tools.md#private-and-shared-accounts).

## What agents can do

| Action | Does | Asks first by default |
| --- | --- | --- |
| `list_calendars` | Lists your calendars: their ids, names, which is the default and which can be changed. | No |
| `list_events` | Lists the events between two times, earliest first, 50 a page. Each occurrence of a recurring event is listed, with its series' id. | No |
| `get_event` | Reads one event: its times, place, organizer, attendees and their answers, its text, its recurrence and its online meeting link. | No |
| `find_free_time` | Finds the free stretches between two times, at least a given number of minutes long (30 by default), over 62 days at most. | No |
| `create_event` | Adds an event, timed or all-day, once or recurring (daily, weekly, monthly or yearly). Attendees given get an invitation. | **Yes** |
| `update_event` | Changes the fields given of an event. For a meeting you organize, Microsoft sends the attendees the update. | **Yes** |
| `delete_event` | Deletes an event. For a meeting you organize, Microsoft sends the attendees a cancellation. | **Yes** |
| `respond_to_event` | Answers an invitation: accept, tentative or decline, with an optional comment to the organizer. | **Yes** |

A recurring event ends on a date (`until`), after a number of times (`count`), or never when neither is given; not both. The text of an online meeting (a Teams meeting) can't be changed through `update_event`, as that could remove its link: change it in Outlook.

Every action that changes the calendar asks first, because each may tell other people. Such an action given something it can't use (reminders, or a comment with an answer that isn't sent) is refused, and the agent is told which: nothing is changed without it. See [Tool permissions](../inbox/permissions.md) to change what asks first.

### Times and time zones

- An agent names the time zone it wants times in, such as `Europe/Paris`; without one, times are in UTC.
- An event is created in the time zone the agent gives, so a recurring event stays at the same hour when the clocks change.
- An all-day event is shown as its dates in the time zone it was made in, whatever zone the agent names. Its end is the day after its last day, as in Outlook.
- In free time, events shown as free or working elsewhere, and cancelled ones, don't take the time. All-day events shown as busy or away do, for their whole days in the time zone they were made in.

### Recurring events

`list_events` lists each occurrence, with the id of its series. Changing, deleting or answering an occurrence's id acts on that occurrence alone; the series' id acts on every occurrence.

## Add and connect the tool

1. Open the account menu, then **Plugins**, then the **Tools** tab. Click **Browse catalog** and pick **Microsoft calendar**.
2. On the tool's page, click **Connect**. Microsoft's sign-in opens.
3. Pick the account, and accept the permissions Microsoft lists: have full access to your calendars, and keep access.
4. You come back to the tool's page, which says "Connected" and lists the eight actions.

Dispand keeps the sign-in encrypted and renews it by itself. With a work or school account, your organization may require an administrator's approval first, as for [Microsoft mail](microsoft-mail.md#your-organizations-approval).

## A client the install provides

The Microsoft client an install provides serves both Microsoft tools, mail and calendar: see [Microsoft mail](microsoft-mail.md#a-client-the-install-provides). It is the same app and the same settings.

## Use your own Microsoft app

Register an app as in [Microsoft mail](microsoft-mail.md#use-your-own-microsoft-app). One app can serve both tools. For the calendar, its delegated permissions are `Calendars.ReadWrite` and `offline_access`.

## No poll preset

There is no ready-made poll trigger for new or changed events: Microsoft gives no reliable way to read only the events changed since a time.

## Remove access

1. Delete the tool in Dispand.
2. To revoke Dispand's access on Microsoft's side, remove it from [your account's apps](https://myapps.microsoft.com/) (work or school) or [your Microsoft account's privacy page](https://account.microsoft.com/privacy) (personal). This removes the access of both Microsoft tools when they use the same app.
