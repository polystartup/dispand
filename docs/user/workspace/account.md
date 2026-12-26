---
title: Your account
description: Sign in and out, turn on two-factor sign-in, write the profile agents read, choose notifications, language and theme, and what an account can't do.
sidebar:
  order: 2
---

Your account belongs to you and is shared by every workspace you can open. This page covers signing in, your profile, your password, two-factor sign-in, language and theme, and what has no screen.

## Sign in and out

:::self-hosted
Open `/login` on your Dispand address, enter your **Email** and **Password**, and choose **Sign in**. Passwords are 8 to 128 characters.

| Message | What to do |
| --- | --- |
| Wrong email or password. | Check both. A forgotten password is set again with the setup code (see below). |
| Too many attempts. Wait a moment and try again. | Wait, then retry. Attempts are limited per client address. |
| Could not reach the server. Try again. | Check your connection or whether the server is up. |
| Something went wrong. Try again. | Retry. |

Self-hosted Dispand has no public sign-up. The first person creates the owner account on the setup screen of a new install (see [Install with Docker Compose](../self-hosting/install.md)). Everyone else joins through an [invitation](people.md#invite-someone). A new person always chooses a password, also when they continue with an identity provider (see [What the invited person does](people.md#what-the-invited-person-does)).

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

Each sign-in, sign-out and password change is recorded in Audit in each workspace you can open, without your IP address or device. Agents that read the Audit see none of these, nor a password reset or two-factor sign-in turned on or off.

When an organization owner deletes you, your sessions end at once and you can't sign in.

## Your profile

Open the account menu, then **Your profile**. The page holds, in order, your **Profile description**, **Notifications** (what you hear about and how, see [Notifications](../inbox/notifications.md#choose-what-you-hear-about)), **Change password** and **Two-factor sign-in**.

Under **Profile description**, write what you know and can answer, then **Save**. The page says "Saved.". When you belong to no workspace, or your organization is refused, **Your profile** opens in a window with the description, **Change password** and **Two-factor sign-in** only.

- The text is limited to 1,000 characters (the counter shows `used / max`). Leave it empty and save to clear it.
- It is stored on your account, so every workspace you belong to sees the same text. Saving it is recorded in Audit as "Profile updated" in each workspace you can open.
- Agents read it to decide whether to ask you. An agent whose **May escalate** is **Auto** asks only people with a profile, so with an empty one it can't ask you.
- A Job can't change your profile.

A short, concrete profile works best: what you decide, which systems you know, which questions to send you. See [When agents ask agents or people](../agents/asking.md).

## Sign-in methods

**Your profile** has a **Sign-in methods** section. The **Password** row has **Change password** (see below). Your password is never removed: it has no **Unlink**.

When your install offers an identity provider, the section has one row for it. A provider never matches you to an existing account by e-mail address: you link it yourself. If the section says "Sign-in methods couldn't load. Reload the page.", Dispand couldn't read which providers you linked: reload to see and change them.

:::self-hosted
The person who runs the server sets one OpenID Connect provider with the `OIDC_` variables. See [Configuration](../self-hosting/configuration.md#sign-in-with-an-identity-provider). If you created your account from an invitation with **Continue with Acme ID**, it is linked already.
:::


- **Link it.** The row says "Acme ID: not linked". Choose **Link Acme ID**, enter your password in the dialog "Enter your password to link Acme ID", and choose **Continue to Acme ID**. A wrong password shows "That password isn't right." and the dialog stays. Cancel, or press Escape, to leave. At the provider you sign in, and Dispand brings you back to **Your profile**. The provider must give the same e-mail address as your account, marked verified. Otherwise the line under **Sign-in methods** says "Acme ID didn't confirm you@example.com as this account's address, so it wasn't linked. Keep signing in with your e-mail address and password." That is also what you see when the provider gives no address at all. If that provider account is already linked to another Dispand account, it says so and links nothing.
- **Sign in with it.** On the sign-in page, choose **Continue with Acme ID** below the form. If the account isn't linked, the page says "This Acme ID account isn't linked to Dispand. Sign in with your password, then link Acme ID in Your profile." If the provider gives no e-mail address for that account, it says "Acme ID didn't give Dispand an e-mail address for this account. Sign in with your e-mail address and password instead." If the provider refuses or doesn't answer, it says "Signing in with Acme ID didn't finish. Try again, or sign in with your password." You can always sign in with your password, also while the provider is down. With two-factor sign-in on, the provider alone doesn't sign you in: the page says "Your account has two-factor sign-in on, so Acme ID alone doesn't sign you in. Sign in with your password, then enter your code."
- **Unlink it.** The row says "Acme ID: linked, since" and the date. Choose **Unlink**, then **Unlink Acme ID** to confirm. You then sign in with your password. If your session is more than a day old, Dispand says "Sign in again to remove this provider." Choose **Sign out**, sign in again, and retry.

Linking and unlinking are recorded in Audit as "Identity provider linked" and "Identity provider unlinked", naming the provider only.

If you leave a company, removing you at the provider only stops new sign-ins through it. Your sessions last until they end, and your password still signs in. A manager removes you from the workspace in [People](people.md#remove-someones-access-to-a-workspace), which ends your access to it. An archived person can't sign in through a provider either.

## Change your password

Open the account menu, then **Your profile**, then **Change password**. Enter your **Current password** and a **New password** (8 to 128 characters), then choose **Save password**. Your other devices are signed out.

## Two-factor sign-in

With two-factor sign-in on, your password alone no longer signs you in: signing in also asks for a code from an authenticator app. It is your choice, off until you turn it on, and holds for your account in every workspace.

### Turn it on

1. Open the account menu, then **Your profile**. Under **Two-factor sign-in**, choose **Turn on**.
2. Enter your **Current password** and choose **Continue**.
3. Scan the QR code with an authenticator app, such as your phone's password manager. On a phone, choose **Open in your authenticator app** instead. If neither works, choose **Copy key** and paste the key into the app.
4. Enter the 6 digits the app shows in **Code from your app**, then choose **Turn on**. Until then, two-factor sign-in stays off.
5. Under "Save your backup codes", keep the ten codes somewhere safe, with **Copy** or **Download as text**, then choose **I saved them**. They aren't shown again: closing **Your profile** or the browser tab, or leaving to link a provider, before that asks you first, but signing out from the account menu doesn't.

If the connection drops as you turn it on, you may see one of these:

- "Two-factor sign-in is on, but we couldn't show your backup codes. Make new ones now." Choose **New backup codes**.
- "Your session ended, and two-factor sign-in may now be on. Sign in again, then make new backup codes in Your profile." Choose **Sign in**. If you are asked for a code, two-factor sign-in is on: enter the one your app shows, then choose **New backup codes** in **Your profile**.

Devices already signed in stay signed in.

:::self-hosted
### Sign in with a code

After your **Email** and **Password**, the sign-in page says "Enter your code": in **Code**, type the 6 digits your authenticator app shows, or one of your backup codes, then choose **Sign in**. Spaces and hyphens don't matter. **Back** returns to the password, to use another account. Every sign-in asks for a code: no device is remembered.

| Message | What to do |
| --- | --- |
| That code didn't work. Codes change every 30 seconds, so enter the latest one. | Enter the code the app shows now. If it keeps failing, check that your phone sets its time automatically. |
| Too many attempts. Wait a few minutes, then try again. | After 5 wrong codes, enter your password again. After 10 in a row, wait 15 minutes: until then backup codes are refused too. |
| This sign-in took too long. Enter your password again. | The code must follow the password within 10 minutes. Start again. |
:::

### Backup codes

Each backup code signs you in once, in place of a code from the app. To replace them, open **Your profile**, choose **New backup codes**, enter your password and choose **Get new codes**. The old codes stop working. If the connection drops before the new ones show, choose **Cancel**, then make new codes again: the old ones may no longer work.

### If you lose your phone

- Sign in with a backup code. Then, in **Your profile**, choose **Turn off**, and turn it on again with the new phone.
- With no backup code left, ask the organization owner to [turn it off from People](people.md#turn-off-a-members-two-factor-sign-in). You then sign in with your password only. An owner can't do this for someone who belongs to another organization too.

:::self-hosted
- The owner, or anyone else, can also have whoever runs the server reset the password with the setup code (see below), which turns two-factor sign-in off.
:::

### Turn it off

In **Your profile**, under **Two-factor sign-in**, choose **Turn off**, enter your password, then choose **Turn off** again. **Keep it on** changes nothing. Turning it on or off is recorded in Audit.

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

There is no screen to change your name or e-mail address, to list your sessions, or to delete your own account.

:::self-hosted
Whoever runs the server sets a new password for any account, the owner's included: on the sign-in page, choose **Forgot password?**, then enter the account's **Email**, a **New password** and the **Setup code** (`DISPAND_SETUP_CODE` in the server's settings), and choose **Set new password**. The account's devices are signed out, its two-factor sign-in is turned off and its identity providers unlinked so the new password alone signs in, and each workspace it can open records the change in its Audit. The answer is the same whether or not an account uses the address, and wrong codes are limited as at setup. A person who forgot their password asks whoever runs the server.
:::

:::hosted
The sign-in page of app.dispand.com has no "forgot password" link. See [The hosted service](../reference/hosted-service.md#support) for how to reach support.
:::

An organization owner can delete you from [People](people.md#delete-and-restore-people), which ends your access.
