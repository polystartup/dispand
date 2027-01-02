---
title: Try Dispand on your computer
description: Run a disposable demo workspace with one command, scripted agents and made-up data, then delete it with Ctrl-C.
editions: [self-hosted]
sidebar:
  order: 0
  label: Try it
---

`npx dispand try` opens a demo of Dispand in your browser, signed in, with nothing to set up. It
needs Node.js 26 or later, and nothing else: no Docker, no account, no API key. It checks your
Node.js first, and says how to update it when it is older.

```sh
npx dispand try
```

To try what's coming, `npx dispand@next try` runs the newest code on `main` instead of the last
release: unreleased, so it may break. `@next` works the same with the other commands, such as
`npx dispand@next runner`.

## What you get

The demo is a made-up coffee roaster, Ember & Oak Coffee Roasters, with its **Wholesale** workspace:

- two tables, **Wholesale orders** and **Roast plan**;
- Stem and two agents: **Order desk**, which works on a runner called **Demo laptop**, and
  **Roast planner**;
- three Jobs that start as the demo opens. One confirms the new orders, one plans the week's
  roasts, and one wants to e-mail an invoice to Harbor Café;
- a workflow, **Monday roast plan**, on a weekly schedule;
- an Approval waiting in the **Inbox**: the invoice Job asks to use the **Billing** tool.

Choose **Allow** on that Approval: the Job finishes and order #1042 turns **Invoiced** in
**Wholesale orders**. Choose **Deny** and the Job ends without sending it.

## What is real and what is not

The app is the real one: the same screens, permissions, Jobs, Inbox and tables as an install. The
rest is a demo:

- The business and its data are made up.
- The agents' replies are scripted. No model is called, so a question the script doesn't cover
  gets a reply saying so, never an invented answer.
- Nothing leaves your computer: the server listens on `127.0.0.1` only and makes no network
  call of its own. No e-mail is sent. Only something you choose to add from the internet, such as
  syncing a plugin marketplace or adding a tool server by its address, reaches it.
- The demo ignores your own Dispand settings, runner configuration and provider keys, even if they
  are in your environment.

## Stop it

Press Ctrl-C in the terminal. The demo stops and deletes its data: everything you did in it is
gone. If the demo stopped without cleaning up (a crash, a closed terminal), the next
`npx dispand try` deletes what it left behind.

## Options

- `--no-open`: don't open the browser; the terminal prints a sign-in link instead. It does the
  same when no browser can be opened, for example over SSH. The link signs you in once.

## Next step

To use Dispand for your own work, [install it](../self-hosting/install.md) on a server you run.
