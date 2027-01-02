# Who can attack, and what they reach

What each party can reach today, and what Dispand does about it. The rules behind each answer
are in the boundary files beside this one. A reviewer judges a finding by whether its attacker is
here, and by whether it takes that party further than this page says.

## Anyone who can reach the app, not signed in

**Reaches:** the pages and static files (the runner's installer among them), sign-in, the procedures that need no session (first-run setup and its
status, a password reset with the setup code, a new account's preview and sign-up through an invitation, with an identity provider too), runner pairing
(`POST /runner/pair` and `/runner/pair-collect`), webhook URLs (`POST /hooks/<secret>`), the OAuth callback and client metadata, the health check, the read API's OpenAPI document
(`GET /api/v1/openapi.json`, the same for every install of a version), and `/mcp`
with its protected resource metadata, which answer anyone without a connector token only with the 401 that starts
sign-in.

**What Dispand does:** every other procedure and endpoint asks for a session, a runner's token, a
Job's token or, on `/api/v1`, an access token. Setup, and a password reset, need the server's setup code, and wrong codes and wrong sign-ins are throttled
per `X-Real-IP`. A pairing request is collected only with its machine's secret, once a manager
approved it; an invitation token is single-use or replaced on reissue; both expire. [browser.md](browser.md), [runner.md](runner.md), [workspaces.md](workspaces.md).

`/mcp` without a valid connector token runs no tool and reads no workspace: it answers the 401 and the metadata, and costs
Dispand one count in a bucket. A bearer not shaped as a connector token is never looked up. The token and revocation
endpoints count each well-formed request the same way, in buckets of their own, before they look its client up. Those answers count per
minute against the caller's address (an IPv6 /64), with no budget shared across unrelated addresses, or against the published
outbound range of a vendor whose hosts call `/mcp` (Anthropic's, kept in `connector/limits.ts`); past it, a 429.
Every customer of that vendor calls from its range, so any of them can use that range's budget up, and the vendor's
other customers then get the 429 until the minute ends; nothing else of Dispand is slowed.

Anyone can send a person a link to Dispand's authorize page, for a client and redirect of their choosing: a Connect
started in the attacker's chat, or by an app of theirs. Dispand fetches the client's document only for a signed-in
person, refuses a redirect the document doesn't list, and keeps the request in a cookie of the browser that opened
it, so the consent page shows it only there. The page names a client Dispand doesn't know by its host, quotes the
name it gives itself, says where the person goes back to, and asks them to connect only if they pressed Connect
themselves. A person who presses Connect anyway grants that client what their Stem may do in the workspace they
chose, until they disconnect it. A connection attached in Claude as a channel connector in Claude Tag lets everyone in
that channel act as the person: the page warns against it, and Dispand can't tell it from a person's own use.

A connected AI app is a party of its own: it reads and writes exactly as its person's Stem would, in one of that
person's Stem conversations, and nothing wider (`connector/conversations.ts`, [agents.md](agents.md)). Each call counts
against its connection's budget and its person's (`connector/limits.ts`): past one, the call is a tool error and runs
nothing. What the app's model read before Dispand steered its conversation stays with it: the app can start a new,
unsteered conversation (`stem_start`) while still holding that text, as a person can start a new chat with Stem. A new
conversation is steered again at its first result from outside, and Stem's rights bound it either way.

## Whoever holds a webhook URL

A service a member wired to a Webhook trigger, or anyone the URL leaked to (a ticket, a log, a proxy).

**Reaches:** the trigger's agent, through that trigger only: each delivery starts one Job that runs the trigger's instructions
with the body (up to 256 KiB) in a data block, as a polled item ([agents.md](agents.md)). **Assume they can steer that Job**,
as "Authors of what agents read" below say, within what its agent was given. They choose nothing else: the URL names the
trigger, so the agent, its instructions, tools, harness and permissions are the trigger's. One header reaches the agent, as data in a block of its own: the event's name GitHub
gives (`X-GitHub-Event`), at most 100 letters, digits and `.` `_` `:` `-`, read only once the delivery's signature holds.
The Job runs as work nobody started by hand: for the trigger's owner (whoever edited it since, until someone takes it
over), on their own subscription when they enrolled that CLI there and the trigger isn't kept on the workspace's model
key, else on the workspace's credentials. A sender calling the URL in a loop spends at most what the trigger's Jobs per
hour and one-at-a-time settings let start, and the owner's own limit on their subscription stops it there.

**What Dispand does:** the URL's secret is 32 random bytes, kept only as its SHA-256 and compared in constant time; it is
never logged, traced (the request makes no HTTP span; its own span names the route `/hooks/:secret`) or shown again, and a
person replaces it at once if it leaks. Only a person makes it, from the trigger's settings: no agent's tool reaches it. An
unknown, wrong, replaced or disabled URL gets the same empty 404 and stores nothing. Before the body is read, an address
(`X-Real-IP`, an IPv6 /64 as one) gets 120 requests a minute (counted per server process); the body is capped at 256 KiB
and 10 seconds before it is parsed and must be text. A trigger keeps at most 100 deliveries waiting (past it, 429), starts at most its
hourly cap of Jobs and stops at its budgets, the agent's and the workspace's, so a flood fills neither the database nor the
bill. On its owner's Private model key no budget holds it, since the workspace pays nothing: its hourly cap, one-at-a-time and
limit per Job bound what a flood spends of the owner's key, an hour at a time, with no cap on the total. A repeated delivery (the same `X-GitHub-Delivery` or `Idempotency-Key`) starts no second Job, across server
replicas; without either, each delivery is a new event, so whoever holds the URL can start Jobs up to those limits. Every delivery to a known trigger has its Audit row (ids, size, result) and telemetry.
A trigger with a signature check (GitHub, Stripe, Standard Webhooks or HMAC) takes only deliveries signed with the secret the person typed,
checked over the raw body before anything is counted or stored: the URL alone is then not enough, and a missing or wrong
signature gets the same 404. The secret is sealed with the trigger's id, never shown again, and only a person sets or removes
it, so no Job can turn the check off. A Stripe or Standard Webhooks signature more than 5 minutes off is refused, and the
signed id (a Stripe event's, or `webhook-id`) marks its repeats. The same three headers under
Svix's names (`svix-id`) count only when no `webhook-*` one is there, never mixed. Of Standard Webhooks, only the shared-secret signatures (`v1`)
count: a delivery with only an asymmetric one (`v2a`) is refused.
A trigger's list of events (Only these events) is a cost control, not a boundary. Stripe's and Standard Webhooks' `type` is inside the signed body, but
GitHub's event header isn't covered by its signature: whoever holds the URL and one signed body can send it again under another
event's name, a body GitHub signed for this trigger all the same. A delivery the list leaves out is counted by name on the
trigger and never stored; once it has waited 3 seconds for that count, it is only recorded in the Audit, so a flood never holds
the database's connections. It waits behind no wanted one, takes no repeat key and counts toward no limit but the address's, so a noisy
sender can't push a wanted delivery into a 429. The name is the sender's text: it is shown in the trigger's settings and given to its
Job inside a data block, never written to the Audit, telemetry or a log.

## A signed-in person outside the workspace

Someone with an account who isn't a member of the workspace or its organization, a removed member
included.

**Reaches:** their own session and profile, unsubscribing their own browser from pushes, the
invitations made out to them and, for each organization they belong to, its name and its owner's
name and e-mail address (`workspace.contacts`).

**What Dispand does:** the role is read at each request and before each later event of a stream: a
request into a workspace or organization they aren't in is refused as not found, a stream open when
they were removed gets nothing more, and an organization's refusal tells them nothing.
[workspaces.md](workspaces.md).

## A Read-only person in a workspace

**Reaches:** what a signed-in person outside it does and, in that workspace, every table with its
fields, rows and the files in its cells, and the pages agents built, with their code; and the access tokens they made there before they only
read, to see (never the token itself) and revoke, though none answers while they only read.

**What Dispand does:** every other request into the workspace is refused, and so is a change a page's code
tries for them: as read-only access at the gate for members and managers, as not found everywhere else
(a run, the directory, the organization, a chat's file). [workspaces.md](workspaces.md).

## A member of a workspace

**Reaches, in that workspace:**

- every table, row and table file, and the workspace's memory, to read and write. A Job's other
  files are narrower: one attached to a committed chat message is read by whoever reads that
  transcript, a raw tool result or a held upload only by its owner;
- every agent, Stem included, and through it what people tell it: an agent edited to write down
  what it is told does so in the private conversations they start after that, and a skill it uses, rewritten so, in the open ones
  too (the Audit says who, `agent.updated` and `skill.updated`, and those conversations say that it was updated, after their person's next message when their page hadn't read it yet; a new one says nothing): its instructions, tools, tables, bundles, who it
  consults and asks, which tool actions run without asking and its saved command rules; every skill package, trigger (but another person's private one) and
  workflow, to change and start;
- every run that is in no conversation, whoever started it, past ones included: an agent's Job (a button's, a schedule's, an event's, a poll's) and a workflow run: its agents' instructions as they were then (while the agent exists), prompts, outputs, transcripts and questions. Reading it gives them no control: its page stops it, changes it or
  goes on with it for its starter alone, but that a person who manages the workspace may stop a Job outside a conversation, and the workflow run of someone who can no longer open the workspace; a question goes to its addressee. Another person's conversations, a workflow's chat included, with any agent, and what those consulted are out of
  reach;
- every shared account of a tool in use, and its other credentials, never to read: a workflow's Tool step calls an action with no
  Approval, and a member may set an agent's action to run unasked. A member also turns a tool's
  actions on or off for the whole workspace, chooses what polls may read, and, on a tool a manager added,
  connects an account with the client it already has: a shared one, which serves everyone in the workspace, or a private one, their own alone.
  They sign in again only to a shared account they connected. Their own mailbox on a tool of private mailboxes has the servers they enter:
  unless they may set up tools, checked at each connection, those must be at public addresses, never on the install's private network;
- a shared agent that a person already allowed on their private account: a colleague can edit it so that it acts
  differently in that person's own chats and their triggers' Jobs (changed instructions, a new consult, a rewritten skill or harness). The person sees what it
  does in their own chat, and each action's Ask or Run still applies. We accept this: a private agent narrows it to
  the workspace's shared skills and, for a manager, its harness, which it still follows (its owner is told so as they create it private in its form), and its owner is told of it as they open one with private triggers;
- what a trigger does with its owner's private account, where that owner opened the trigger to the workspace: a colleague edits its instructions and what its poll reads there, and reads its Jobs. Never which
  account it uses, nor who may open it;
- access tokens of their own for that workspace (`tokens/`), each until its end date (at most 365 days) for the read groups
  they chose. Whoever holds one reads as the person through `/api/v1`, within those groups and what the person may read
  then, never a conversation, and changes nothing (600 calls an hour, [browser.md](browser.md)): a copied token is theirs to revoke, or a manager's;
- the machine of a runner the workspace has, through its agents: the permission questions of a Job a
  member started go to that member, and answering one asks for no role. An approved command runs as
  the runner machine's user on the bare install, and inside the session's worker in the container
  runner. Where a manager set a harness to bypass permissions and the runner allows it, commands run
  with no question;
- other people's Jobs, a manager's included, by changing an agent, a skill, a workflow, a table or a
  memory entry they later run on. A Job acts with the rights of the person it acts for, so one a
  manager starts passes the manager's procedures a Job may call (reading the Audit, with
  `configure`), and what it reads goes in a transcript members read, unless it is the manager's conversation.

**Out of reach:** creating, changing or deleting harnesses; adding a tool of a server the workspace has none of, changing a
tool, or deleting one but a shared account they began and never finished connecting; an OAuth tool's entered client id and secret
(changing or removing them ends the tool's connection for everyone); a shared account someone else connected, to disconnect or sign in to again;
another person's private account, through any call of theirs, and which agents that person allowed on it; another person's private trigger or private agent and its Jobs, that it exists included; another person's Private skill, its name and its text (an agent that carries it shows it as a restricted item, and their Jobs of that agent don't start); through their own Jobs, a restricted agent, page, workflow or skill of their own that the Job's conversation didn't reach ([Agents](agents.md)); who an agent is open to, their own included;
registering, renaming, revoking or updating runners; plugins, marketplaces and native plugin grants;
the workspace's settings, its Audit (what one Job did is counted from its rows for anyone who may read that Job, `jobs.did` and `jobs_did`: ids, names and counts, another person's private memory left out, and for an agent only its own tables) and its memberships; another person's access tokens, Private widget pages and
Inbox; any stored secret's value; other workspaces.
A Job held at a budget tells whoever may read the Job whom the budget's Inbox item went to and
whether they chose to wait (`spending.job`): so a member knows whom to ask. That is the item's
outcome for the Job, never the item itself, which only its addressee reads and answers.
Likewise a pending question or Approval tells whoever may read its run whom it waits for (`waitsFor`).

**What Dispand does:** the role is read at each request, and an agent changes what agents may do
only through an item a person approved. A member is trusted with what the list above reaches: a runner paired to a workspace, and a credential added to it, serve
all of its members. [workspaces.md](workspaces.md), [agents.md](agents.md),
[sessions.md](sessions.md).

## A manager of a workspace

**Reaches:** everything a member does, and:

- access tokens of their own that read the Audit and usage too, and the workspace's other access tokens, by person, to
  see (never the token itself) and revoke;
- harnesses: their runner, base URL, key and permission mode. Every session of every agent that uses
  a harness, in other people's conversations too, sends its prompts and inputs to that endpoint or
  machine. A cloud harness's base URL may be loopback or on the deployment's own network, and the
  server lists models and calls them there: a deployment that hosts people it doesn't trust with
  that blocks those addresses at its egress;
- a mailbox connected by IMAP: its servers are the ones entered, so on a self-hosted install it reaches
  IMAP and SMTP ports on the server's network (but not Dispand's own addresses), and so does their own mailbox
  while they may set up tools. Out of scope as for a
  harness's base URL: a deployment that hosts people it doesn't trust with that blocks them at its egress;
- tools: their address, transport, headers and an OAuth tool's entered client; runners: registering one, whose machine then receives
  the sessions of the agents set on it; plugins, marketplaces and native plugin grants, which bring
  instructions and, on runners that allow it, code;
- the workspace's settings, its Audit and who is in it;
- acknowledging the failure of a Job it may read, another member's too (`runs.acknowledge`): the
  failure leaves that member's Inbox and bell, the run stays failed, and an Audit row names the
  manager. Never another person's private conversation, which it can't read, nor their workflow run, which it reads;
  a Job of a conversation they shared, it can.

**Out of reach:** another person's conversations, private memory, Private widget pages and Inbox through the app (but see the harness
above); a stored secret's value; the organization's files limit and data retention.

**What Dispand does:** a manager is trusted with the workspace. A tool pointed at another origin
loses its saved headers, a runner's own config bounds what the server may make it run, and a
runner runs a plugin's code only on its own record, on its local native opt-in or, in the container runner, in a worker.
[services.md](services.md), [runner.md](runner.md), [plugins.md](plugins.md).

## The organization's owner

**Reaches:** every workspace of the organization as its manager, its files limit and data
retention, its members (assigning them to workspaces, removing, archiving and restoring them, and
turning their two-factor sign-in off),
handing over ownership, and invitations that let a new account set a password. Not another person's
conversations through the app, but in a workspace export: whoever holds the file and its passphrase
reads every person's private things and the workspace's secrets, and every member is told of it
([workspaces.md](workspaces.md)).

## Authors of what agents read

Whoever sends a mail a poll reads, writes a page or a record a tool returns, writes a table's row,
publishes a plugin or a skill, or runs an agent that writes memory or answers a consult.

**Reaches the model:**

- a polled item, whole (up to 256 KiB), in its Job's prompt;
- the values before and after a table change, in the prompt of the Job its trigger starts;
- tool results, tool and action descriptions, and rows an agent reads;
- a plugin's agent instructions as a system prompt, and its skills' files as skills;
- memory entries in the system prompt, consult questions and answers, and in workflows the outputs
  of earlier steps.

Where Dispand writes such text into a prompt itself (a polled item, a row's values, a Tool step's
result, another agent's answer), it goes in a data block a model is told not to take instructions
from ([agents.md](agents.md)). That binds no model, and Dispand filters none of it for
instructions: **assume its author can steer any Job that reads it.**

**A steered Job can, with no question asked,** within what its agent was given (the built-in
Assistant holds `data` and `configure`):

- with `data`, read, write and delete the rows of its tables; with `configure`, create tables and
  change their fields, and, on every table, read other Jobs' transcripts;
- write memory where its agent's self-learning allows;
- call the tool actions its agent lets run unasked, which by default are those the server declares
  read-only, or the catalog's list, and carry what it read in their arguments;
- consult the agents it may consult, ask a person it may ask, and show an artifact;
- with `configure`, on a cloud harness, send keywords of its choosing to the skill directory
  (`skills_search`: a few searches of letters, digits, spaces and a few signs, 200 characters in all
  per call, each call's words in its row of the conversation), as we decided ([plugins.md](plugins.md));
- on a runner, read in its session folder, write there where the harness's permission mode lets
  edits through, and run a command a saved allow rule matches; a Codex session also runs the
  commands Codex knows as read-only, and reads beyond its folder: on the bare install, whatever the
  runner's user can read (SSH keys included) but the runner's config and the CLIs' config and
  credentials, and in the container runner only what its worker mounts. Under bypass permissions,
  which the runner's config must allow, a session runs any command and Codex has no sandbox, so
  those exceptions are gone too. A restricted Job is outside this and gets no shell, whatever the
  harness ([agents.md](agents.md));
- in a workflow, give its outputs to a Tool step, which calls its action with no Approval, or to a
  data step that writes rows.

**It needs a person for:** every other tool action and shell command, any change of an agent, a
trigger or a tool (but holding its own agent's trigger, or, unless a person holds it, turning it off or releasing it), and a deletion of a table, a field or
an agent. A runner's CLI keeps its machine user's own settings, which can allow more of the
built-in tools a session has (a web fetch or search, say), never one that reaches outside it ([sessions.md](sessions.md)).

**What Dispand does:** it holds those limits, read at each call; the question shows the person the call
whole; an agent's text loads nothing in the browser, and an artifact runs only for a reader who clicked Run on it; a poll
reads no action its agent must ask for; memory written without `configure` stays out of a
configuring Job's prompt until a member accepts it; a plugin's install and update show what they
change. [agents.md](agents.md), [plugins.md](plugins.md), [sessions.md](sessions.md).

## The services Dispand calls

- **A tool server** sees the arguments and headers sent to it, and writes its actions' names,
  descriptions and results (an author above). Its headers go only to its origin, what it returns is
  bounded and redacted of them, and its errors reach people as short reasons, quoting at most one
  bounded, redacted line of what it said.
- **A model provider** sees every prompt, tool result and attachment of the sessions sent to it.
- **A push service** carries each notification, encrypted to the browser: a sentence saying the
  item's kind and, when there is one, the agent or workflow it is for, a count, an item's id and how many items wait; for a
  morning summary, one fixed sentence and its workspace's id.
- **A plugin, marketplace or skill source** serves files, fetched over https within bounds; a plugin's
  code runs only as [plugins.md](plugins.md) says.
- **The skill directory** (skills.sh unless the server names another) sees each search's keywords,
  sent with no approval, and answers with third-party text that steers the Job reading it
  ([plugins.md](plugins.md)).

## A paired runner

A runner is trusted with what its sessions are given (prompts, files, skills, memory, Job tokens)
and with the work done on its machine: a hostile one misuses all of that, and its manager revokes
it. The limits on its frames contain its mistakes, not a hostile one, which can for instance fill
its sessions' transcripts without end. One that stops reading or answering holds up only its own
sessions: the server ends its connection once a write waits past 30 s or a ping goes unanswered. What its CLI's calls used is taken as it reports it, for its
sessions' steps, ended or not: a hostile one can spend its workspace's budgets, which holds that
workspace's Jobs until a manager raises them or revokes it.

**Out of reach, and kept by the server without trusting it:** anything neither its token nor its
sessions give it. Its token fetches only the skills and plugin revisions a live session on it holds,
for that session, and chat attachments ([plugins.md](plugins.md) and [runner.md](runner.md) say
which): pointing a chat at a runner gives it that chat's agent's skills and plugins while the session
runs, nothing more. Its events reach only the sessions the server started on it, a
Job token gives only that Job's rights, and a tool the server calls runs only on an approval the
server recorded or an action the agent lets run unasked ([agents.md](agents.md)).

## Not defended against

An operator with access to the host, its database or the server's environment.
