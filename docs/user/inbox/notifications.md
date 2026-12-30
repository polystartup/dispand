---
title: Notifications
description: How Dispand tells you something waits or a Job of yours failed (Inbox count, notifications, a morning summary), and how to choose in Your profile.
sidebar:
  order: 3
---

Dispand tells you about items waiting for you with the Inbox count, browser notifications and, where your install sends mail, e-mail. You choose what you hear about, and how, under **Notifications** in [Your profile](../workspace/account.md#your-profile).

## The Inbox count

The **Inbox** row in the sidebar shows how many items wait for you, up to "99+". It updates while the app is open. Answer what waits in [The Inbox](inbox.md). If this browser allows notifications from Dispand but has no subscription to them (for example, after you signed out), an open Dispand tab shows the alert for a new Question or Approval itself.

## Browser notifications

With browser notifications on, your browser alerts you when something needs you, even with no Dispand tab open.

### Choose what you hear about

Open the account menu and select **Your profile**. Under **Notifications**:

- **Tell me when** has three switches: **An approval or question waits for me** and **A Job of mine fails**, both on to start, and **An agent leaves me a note**, off to start, so notes never become noise.
  **A morning summary, at** *8:00* is there too, off to start (see [Morning summary](#morning-summary)).
- **Tell me by** has **Notifications on my devices**, on to start, with the browser's own settings below it, and **E-mail to** *your address*, off to start (see [E-mail](#e-mail)).

Each switch saves as you flip it, and the page says "Saved.". With a switch off, nothing of that kind is sent to any of your devices; turned on again, what still waits goes out as one notification. The Inbox links there at the bottom: "Choose what you hear about and how in Your profile."

### Turn them on

1. Open the account menu and select **Your profile**.
2. Under **Notifications**, go to **Browser notifications**, below **Notifications on my devices**.
3. Select **Turn on** and allow notifications when your browser asks.

The section then reads "On: this browser tells you what you chose above, even with no Dispand tab open." While no device of yours gets notifications, the page says "No device gets notifications yet. Turn them on here, on each phone or computer you use." Turn them on in each browser you use. They are per person and per browser.

Dispand also asks once, where it matters, in a browser where notifications are not on yet: "Get told on this device when an agent needs you, even with Dispand closed." It asks on the setup card of a conversation whose setup has a trigger that starts Jobs by itself (a schedule, a poll, a table change or a webhook), and at the top of the Inbox the first time something waits for you and none of your devices gets notifications. Select **Turn on**, then allow notifications when your browser asks, or **Not now**. Either answer is kept for that browser, and it doesn't ask again. Your browser asks only after you select **Turn on**, never when the page opens.

### On a phone

On Android, open Dispand in Chrome and turn notifications on as above.

On an iPhone or iPad, Safari sends notifications only to Dispand added to your Home Screen:

1. Open Dispand in Safari.
2. Tap **Share**, then **Add to Home Screen**.
3. Open Dispand from your Home Screen and sign in.
4. Open **Your profile** from the account menu and select **Turn on** under **Browser notifications**.

In Safari on an iPhone or iPad, the section says these steps instead of a **Turn on** button.

### Your devices

Under **Devices that get notifications**, the section lists each browser that gets them, such as "Chrome on Android · since Dec 12, 2026". The one you are using is marked **This browser**.

- **Turn off** stops notifications in this browser, an open Dispand tab's alerts included. Select **Turn on** to get them again.
- **Remove** takes a device off the list, for example a phone you no longer use. It gets no notification from then on, and doesn't come back by itself: turn notifications on again on that device to add it back.

The list shows even in a browser that can't get notifications, so you can remove a device from any browser.

### What is sent

- With **An approval or question waits for me** on: a new Question or Approval of yours, asked after you turned notifications on in that browser. Managers also get one for a spending item: a budget that holds work, or a Job at its limit per Job. For a private agent, its owner gets it instead. Consults between agents, setup items and the warning at 80% of a budget aren't sent.
- With **A Job of mine fails** on: a Job of yours that failed by itself, after you turned notifications on in that browser. Yours means you started it, or it was started by a schedule or a trigger that is yours. A Job stopped by someone isn't sent. A schedule or trigger that keeps failing sends one notification, then none until you see to its failure in the Inbox (see [Failed Jobs](inbox.md)); its next failure after that sends one again.
- With **An agent leaves me a note** on: a note an agent left you ([Notes from your agents](inbox.md#notes-from-your-agents)) that you haven't read yet. It reads "*agent* left you a note.", never the note's words.
- A short text, such as "*agent* has a question for you." or "*agent* needs your decision.", with ", and *n* items wait in all" when several wait. A page's request reads "A page asks for your approval.", never who asked, the page or what it changes. A trial's Approval reads "*agent*'s trial needs your decision. Nothing happens unless you approve, and what you approve happens for real." A spending item reads like "*agent*'s budget is holding its work." or "Jobs of *agent* reached their limit per Job.", and one about a conversation you can't read names no agent. A failure reads "A Job of *agent* failed.", with ", and *n* Jobs failed in all" when several did. It is in the language you chose under **Language** in the account menu, else in your browser's.
- Never a question's text, an answer, a proposal, an amount, why a Job failed or a note's words.
- A new alert replaces the previous one of its kind (a failure never hides an Approval). Selecting it opens the Inbox at that item.
- The number of items waiting for you, shown on the app's icon where the device has badges (an iPhone or Android Home Screen app, an installed desktop app) and you allowed notifications. The open app keeps it current, and clears it when nothing waits, when you turn notifications off in that browser and when you sign out. A notification that arrives while the app is closed sets it to what waits in its workspace and your failures there, without setup items.

Items asked within 10 seconds of the first go out as one notification. If a device can't be reached, Dispand tries again after 1 minute, then waits twice as long each time, up to 1 hour.

Signing out removes that browser's subscription, and so does **Switch account** on an invitation page.

If your session ends without signing out and someone else signs in on that browser, its notifications become theirs once they open the **Inbox**. To get yours there again, sign in and open the **Inbox**.

## E-mail

With **E-mail to** *your address* on in **Your profile**, Dispand e-mails you what you chose under **Tell me when**:

- What came after you turned it on, each item once. Each workspace has its own e-mails, at most one an hour: what comes in the meantime goes in its next one. A failing schedule or trigger is mailed once until you acknowledge its failure in the Inbox.
- The same sentence as the notification, for the newest item, such as "A Job of *agent* failed.", then how many items wait for you in that workspace, with a link to its Inbox. It is in the language you chose under **Language**, else in English.
- Never a question's text, an answer, a proposal, an amount, why a Job failed or a note's words. An e-mail about a note alone says "Nothing waits for you." with the link to the Inbox.
- Reading a failed Job or a note by e-mail takes access to each restricted item its Job used, checked when the e-mail is sent.
- A link to **Your profile** to turn it off. Replies to the address it comes from aren't read.

The switch shows only where it can reach you. Otherwise the section says why:

- "This Dispand doesn't send e-mail. Turn on notifications on your devices instead." Your install has no way to send mail.
- "Your e-mail address isn't verified, so nothing is sent to it."

## Morning summary

Turn on **A morning summary, at** *8:00* under **Tell me when** to get one notice a day in each of your workspaces, only when there is something to say. Choose an hour from 5:00 to 11:00. It is read in your browser's time zone when you turn it on, shown below the switch, such as "8:00, Europe/Paris". Select **Change** to choose another, then **Save**. If your browser is in another time zone later, the section says so and offers it: nothing changes by itself.

The notice says "Your morning summary is ready." and nothing else, on what you chose under **Tell me by**. An e-mail for it comes on top of the one an hour of [E-mail](#e-mail). Selecting it opens **Your morning summary**:

- **Moves on soon**: the Questions waiting for you that go to someone else, or close unanswered, within 24 hours. Select one to answer it.
- **Waits for you**: how many things wait in the Inbox, and since when.
- **Since yesterday 8:00**: how many Jobs of yours a schedule or a trigger started since the last summary, and how they ended, by agent and trigger, those with failures first. Select one to open that agent's Jobs. Conversations and Jobs you started yourself aren't counted.

A part with nothing in it isn't shown. Opened on a later day, the page shows the Jobs of the last summary's period, and says "Newer things are in the Inbox.". A summary that couldn't be sent by 11:00 (by noon if you chose 11:00) is skipped that day. So is one with no device or e-mail to go to, and one that may already have gone out, so that you don't get it twice. The next one covers its period, up to 7 days.

## If it doesn't work

- **"Blocked in this browser's settings."** You refused notifications. Allow them for the site in your browser's settings, then reload.
- **"Notifications could not be turned on in this browser. Try again."** Retry. If it persists, check your browser blocks nothing for this site.
- **"That didn't go through. Try again."** Turning off or removing a device failed, for example offline. Nothing changed: retry.
- **"On iPhone or iPad: tap Share, then Add to Home Screen…"** You are in Safari on an iPhone or iPad. Follow [On a phone](#on-a-phone).
- **"Browser notifications need HTTPS or localhost. The bell still counts what waits."** The page isn't served over HTTPS, or this browser has no notifications. The Inbox count still works.

:::self-hosted
Browser notifications need the app served over HTTPS, or opened at `localhost`. A plain HTTP install can't turn them on. Set up HTTPS first: see [HTTPS and reverse proxy](../self-hosting/reverse-proxy.md). The server sends each notification through your browser vendor's push service, so it needs outbound HTTPS access to the internet. A self-hosted install sends no e-mail: **Your profile** says so instead of offering it, and Dispand alerts you through the Inbox count and browser notifications.
:::

:::hosted
app.dispand.com is served over HTTPS, so you only need to allow notifications in your browser.
:::
