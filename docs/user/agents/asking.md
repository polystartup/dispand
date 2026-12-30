---
title: When agents ask agents or people
description: How an agent consults another agent, how a Question reaches a person, who is asked first, the 72-hour limit per person, and the settings that control both.
sidebar:
  order: 7
---

An agent that needs an answer can ask another agent (a consult) or a person (a Question). Two settings on each agent control this: **May consult** and **May escalate**. See [Create and edit agents](agents.md).

## Consults: agent to agent

A consult is one question from an agent to another agent, in the middle of a Job. The consulted agent gets its own Job and answers. The asking agent then goes on.

**May consult** has three modes:

| Mode | Meaning |
| --- | --- |
| **Disabled** | Asks no agent. |
| **Auto** | Any agent it may ask, up to 50. If more qualify, only the first 50 are offered: pick them yourself. |
| **Whitelist** | Only the agents you add with **Add an agent to consult**. Up to 50. |

Rules:

- The asking agent reads each agent's **Description** to know what it is for and when to consult it. Write a good one on every agent others may consult.
- An agent that can change the workspace (**Change tables and fields**) can consult any agent. One that can't may consult only agents that can't either, because a question steers the agent that answers it. A pair that breaks this rule shows as **Inactive** in the list.
- The question can steer the consulted agent, and its answer may quote what it reads in tables the asking agent can't read. Only add agents you trust with that.
- A [private agent](agents.md#private-agents) is offered only in its owner's own private conversations.
- After a consult from a private conversation, the consulted agent saves nothing to memory, since that would reveal the question.
- When an agent that can't change the workspace answers one that can, the asking Job counts as steered: from then on, every change it makes asks a person first. Its tools ask before every action too, and on a runner its commands, unless its agent is set to **Keep its own settings** ([Tool permissions](../inbox/permissions.md#after-consulting-an-agent-that-cant-change-the-workspace)).
- A steered Job consults nobody, unless only consults steered it and its agent keeps its own settings. Its question then starts the consulted Job steered, unless that agent meets the same rule.

You see consults in the thread (for example "Consulting Ops…", "Ops is waiting for an answer." and **See what Ops did**), on the Job's page under **Consults** ("Consulted Ops", or "Consulted by" the asking agent), and in an agent's **Jobs** tab ("waiting on Ops").

## Asking people

An agent asks a person with a Question in the [Inbox](../inbox/inbox.md). Where the Question goes depends on where the agent is working.

### In a conversation

The Question goes to the person chatting, and to nobody else: **May escalate** does not apply. In the chat itself, the Question waits for their answer with no time limit, and the message box says "Answer the question above to continue." A Question from an agent the conversation consulted also goes only to that person. It waits 72 hours, then settles with "Nobody answered this question: decide, or end with what you have".

### Outside a conversation

A Question asked outside a conversation, for example by a Job that a button, a schedule, a table change or a poll started, goes to one person at a time. Each person has 72 hours to answer before it moves on, and nobody is asked twice.

1. The person who started the Job by hand (for example with a button), while they are still a member, whatever **May escalate** says. A schedule, a table change or a poll has no such person.
2. If no person started it: a person the agent picked from its **May escalate** list. The agent reads people's descriptions in **Your profile** to choose, so a good profile makes you the right addressee. With **Prefer to ask agents over humans** on, its ask tool lists agents first and tells it to ask an agent unless none can answer.
3. Then the creator of the agent.
4. Finally, the organization owner.

Steps 2 to 4 happen only while **May escalate** isn't **Disabled**. When the person who started the Job doesn't answer in time, the Question goes to step 3. When nobody is left, or when the agent may not ask a person, the Question settles with "Nobody answered this question: decide, or end with what you have" or "Your agent may not ask a person: decide, or end with what you have", and the agent goes on with its own decision.

**May escalate** modes:

| Mode | Meaning |
| --- | --- |
| **Disabled** | Asks no person. |
| **Auto** | Any member with a profile, up to 50. |
| **Whitelist** | Only the people you add with **Add a person to ask**. |

Stem starts on **Whitelist** with nobody picked: what its scheduled Jobs ask reaches whoever opened Stem first, then the organization owner.

### What you see

In the Inbox, a routed Question reads, for example, "Mail triage asks you". When it reached you because someone else couldn't answer, it says why: "Alex didn't answer in 72 h", "Alex can no longer be asked", "No one listed fits" or "The person picked can't be asked".

On the Job's page, each Question says who it was asked of, for example "Asked of Alex (hop 2 of 3)" or "Asked of Alex, who started it".

To set your own description, open the account menu, then **Your profile**: what you know and can answer, up to 1,000 characters. See [Your account](../workspace/account.md).
