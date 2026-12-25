---
title: Your account
description: Sign in and out, write the profile agents read to route questions to you, choose your notifications, language and theme, and what an account can't do.
sidebar:
  order: 2
---

Your account belongs to you and is shared by every workspace you can open. This page covers signing in, your profile, language and theme, and what has no screen.

## Sign in and out

:::self-hosted
Open `/login` on your Dispand address, enter your **Email** and **Password**, and choose **Sign in**. Passwords are 8 to 128 characters.

| Message | What to do |
| --- | --- |
| Wrong email or password. | Check both. A forgotten password is set again with the setup code (see below). |
| Too many attempts. Wait a moment and try again. | Wait, then retry. Attempts are limited per client address. |
| Could not reach the server. Try again. | Check your connection or whether the server is up. |
| Something went wrong. Try again. | Retry. |

Self-hosted Dispand has no public sign-up. The first person creates the owner account on the setup screen of a new install (see [Install with Docker Compose](../self-hosting/install.md)). Everyone else joins through an [invitation](people.md#invite-someone).

If sign-in is refused for every account and the page loads fine, see [Troubleshooting](../self-hosting/troubleshooting.md).
:::

:::hosted
Open `/login` on app.dispand.com, enter your **Email address** and **Password**, pass the robot check, and choose **Sign in**. Passwords are 8 to 128 characters.

| Message | What to do |
| --- | --- |
| Wrong email address or password. | Check both. There is no password reset (see below). |
| We couldn't check that you're not a robot. Try again. | Retry the check, then sign in again. |
| Too many attempts. Try again later. | Wait, then retry. |
| Signing in failed. Try again in a few minutes. | Wait a few minutes, then retry. |
| We couldn't reach Dispand. Check your connection and try again. | Check your connection. |

New accounts are created only from the sign-up page, which e-mails you a link ([Sign up](../get-started/sign-up.md)). An invited person with no account signs up the same way (see [What the invited person does](people.md#what-the-invited-person-does)).
:::

You stay signed in for 7 days. Using Dispand extends that, at most once a day.

To sign out, open the account menu at the bottom of the sidebar, then **Sign out**. Signing out also removes this browser's notification subscription. If it fails, the menu says "Could not sign out. Try again."

When an organization owner deletes you, your sessions end at once and you can't sign in.

## Your profile

Open the account menu, then **Your profile**. The page holds, in order, your **Profile description**, **Notifications** (what you hear about and how, see [Notifications](../inbox/notifications.md#choose-what-you-hear-about)) and **Change password**.

Under **Profile description**, write what you know and can answer, then **Save**. The page says "Saved.". When you belong to no workspace, or your organization is refused, **Your profile** opens in a window with the description and **Change password** only.

- The text is limited to 1,000 characters (the counter shows `used / max`). Leave it empty and save to clear it.
- It is stored on your account, so every workspace you belong to sees the same text. Saving it is recorded in Audit as "Profile updated" in each workspace you can open.
- Agents read it to decide whether to ask you. An agent whose **May escalate** is **Auto** asks only people with a profile, so with an empty one it can't ask you.
- A Job can't change your profile.

A short, concrete profile works best: what you decide, which systems you know, which questions to send you. See [When agents ask agents or people](../agents/asking.md).

## Language

In the account menu, the globe button (its tooltip starts with **Language**) offers **Browser's language**, **English** or **Français**.

- The choice is saved on your account and follows you to other browsers.
- **Browser's language** uses the first of English or French in your browser's languages, and English when it lists neither.
- Text missing in French appears in English.
- If saving fails, you see "Could not save the language. Try again."

:::hosted
The sign-up and sign-in pages follow your browser's language. **Billing** and **Your organizations** are in English only.
:::

## Theme

In the account menu, the theme button beside the globe (its tooltip starts with **Theme**) offers **System**, **Light** or **Dark**. The choice is saved in this browser only, not on your account.

## Notifications

Browser notifications are switched on in **Your profile**. See [Notifications](../inbox/notifications.md).

## What an account can't do

There is no screen to change your password, name or e-mail address, to set up two-factor authentication, to list your sessions, or to delete your own account.

:::self-hosted
Whoever runs the server sets a new password for any account, the owner's included: on the sign-in page, choose **Forgot password?**, then enter the account's **Email**, a **New password** and the **Setup code** (`DISPAND_SETUP_CODE` in the server's settings), and choose **Set new password**. The account's devices are signed out, its two-factor sign-in is turned off so the new password alone signs in, and each workspace it can open records the change in its Audit. The answer is the same whether or not an account uses the address, and wrong codes are limited as at setup. A person who forgot their password asks whoever runs the server.
:::

:::hosted
The sign-in page of app.dispand.com has no "forgot password" link. See [The hosted service](../reference/hosted-service.md#support) for how to reach support.
:::

An organization owner can delete you from [People](people.md#delete-and-restore-people), which ends your access.
