---
title: Hosted or self-hosted
description: What differs between app.dispand.com and a self-hosted install, and what is the same, from workspaces and e-mail to upgrades and plans.
sidebar:
  order: 2
---

Dispand runs in two editions from the same public code. The app you use every day is the same in both: Stem, agents, chats, triggers, Jobs, the Inbox, tables, tools and runners. What differs is who runs the server, how accounts start, and what a plan or an install includes.

## At a glance

| Topic | Self-hosted | Hosted |
| --- | --- | --- |
| Who runs the server | You, with Docker Compose. | Dispand, at `app.dispand.com`. |
| Cost | Free (Apache-2.0). | Paid plans. |
| First account | The first visit shows a setup screen that asks for a setup code you chose. | You sign up with your e-mail address, open the link you receive, and pick a plan. |
| Workspaces | One per install. | Basic 1, Premium up to 10, Enterprise unlimited. |
| Organizations | One, created by setup. | Your sign-up creates one, unless an invitation already waits for your address. An account can belong to several through invitations. |
| E-mail | The app sends none. | Sign-up links and a notice when an address already has an account. When an invitation is e-mailed too, the dialog that creates it says so. |
| Forgot a password | Whoever runs the server sets a new one with the setup code. | No reset exists. |
| Push notifications | Need HTTPS. | Always HTTPS. |
| HTTPS, upgrades, backups | Yours. | Dispand's. |
| Billing | None. | A Billing page for the organization owner. |
| Claude Code and Codex | On runners you run. | On runners you run. |
| Support | Community support on GitHub. | Set by your plan. |

## Workspaces and organizations

:::self-hosted
A self-hosted install is limited to one workspace. The setup screen creates it, along with one organization, and Dispand refuses a second workspace: "Self-hosted version is restricted to one workspace". The person who sets the install up is the organization owner. Others join by invitation.
:::

:::hosted
An organization can hold several workspaces, and your plan sets how many: Basic 1, Premium up to 10, Enterprise unlimited. The owner creates workspaces with **New workspace** in the workspace switcher. The plans limit workspaces only, not people. See [Organizations and workspaces](../workspace/organizations.md) and [Plans and billing](../workspace/billing.md).
:::

## Signing up and signing in

:::self-hosted
There is no public sign-up. On a fresh install, the first visit opens a setup screen where you create the owner account with the `DISPAND_SETUP_CODE` you put in the server's settings. After that, new people join through an invitation link, and only an invitation made by the organization owner can create a new account. See [Install with Docker Compose](../self-hosting/install.md) and [People and roles](../workspace/people.md).
:::

:::hosted
Anyone can sign up at `app.dispand.com/signup`: you enter your e-mail address, open the link Dispand e-mails you (it works for 24 hours), choose a name and a password, and then pick a plan on the Billing page. Sign-in and sign-up are protected by a robot check. See [Sign up](sign-up.md).
:::

In both editions, sign-in uses an e-mail address and a password. You change your password and turn on [two-factor sign-in](../workspace/account.md#two-factor-sign-in) from **Your profile**. A self-hosted install can also offer one OpenID Connect provider, which people link to their account with their password (see [Sign-in methods](../workspace/account.md#sign-in-methods)). There is no passkey, and a provider never creates an account. On a self-hosted install, whoever runs the server sets a forgotten password again with the setup code.

## E-mail

:::self-hosted
A self-hosted install sends no e-mail at all. When you invite someone, Dispand shows an invitation link: you copy it and give it to the person yourself. The link expires after 7 days. Notifications reach people through the Inbox and, when the install runs over HTTPS, browser push.
:::

:::hosted
Dispand e-mails the sign-up link, and a notice when someone signs up with an address that already has an account. The person who invites always gets an invitation link to copy and hand over. When Dispand also e-mails the invitation, the dialog says "Invitation sent to ..."; otherwise, handing the link over is up to them, as on a self-hosted install. The link expires after 7 days. A person without an account signs up from the link with the invited address, and comes back to the invitation once the account exists.
:::

## Upgrades, backups and HTTPS

:::self-hosted
You run all of it. You choose when to upgrade (see [Upgrade](../self-hosting/upgrade.md)), you back up the database and the files volume (see [Back up and restore](../self-hosting/backup.md)), and you put a reverse proxy with HTTPS in front of the app (see [HTTPS and reverse proxy](../self-hosting/reverse-proxy.md)). Browser push notifications only work over HTTPS. The reference Compose file runs the app and PostgreSQL 18 together.
:::

:::hosted
Dispand handles HTTPS, upgrades and backups. You don't choose when an upgrade happens. When an upgrade no longer accepts a runner's protocol version, that runner shows **Needs an update** with the commands to run. See [The hosted service](../reference/hosted-service.md) and [Update a runner](../runners/update.md).
:::

## Runners

Claude Code and Codex run on machines you control, through runners, in both editions. A runner connects out to Dispand, so you need no inbound port either way. The runner flow, the setup targets and the pairing steps are the same. See [Runners](../runners/index.md).

:::hosted
Your pair command names `https://app.dispand.com`. app.dispand.com can't reach addresses on private networks: reach them through a runner on that network, for example with a [runner tool](../tools/tools.md#run-a-tool-on-a-runner).
:::

Agents on cloud harnesses (Anthropic, OpenAI or an OpenAI-compatible API) need no runner.

## Gmail and Microsoft 365

In both editions you connect Gmail or Microsoft 365 to an agent through the tool pages: [Gmail](../tools/gmail.md) and [Microsoft 365](../tools/microsoft-365.md).

## What neither edition has

- Hosted workers: agents that use Claude Code or Codex need a runner that stays on.
- Dispand has no SOC 2 report and no mobile app.
- There is no tool to move data from one edition to the other. To move to or from app.dispand.com, write to hello@dispand.com first.

## Which one to pick

Choose self-hosted when you want to run the server yourself, keep it on your network, or pay nothing. You take on upgrades, backups and HTTPS. Choose hosted when you want Dispand run for you, or more than one workspace in an organization. Either way you keep your own machines for Claude Code and Codex.
