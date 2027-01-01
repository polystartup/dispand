---
title: Tools
description: Give agents access to other services through MCP servers. Add one by URL, pick one from the catalog, sign in with OAuth, or run one on a runner.
sidebar:
  order: 1
---

A tool is an MCP server that your agents and workflows may call. Each action the server offers (search mail, create an issue, scrape a page) is one action of the tool. To manage them, open the account menu, then **Plugins**, then the **Tools** tab. The page is titled "Tools", with the subtitle "MCP servers your agents and workflows may call."

The page has three buttons: **Browse catalog**, **Add MCP server** and **Add runner tool**.

## Two kinds of tool

| Kind | Where it runs | Shown in the list as |
| --- | --- | --- |
| HTTP | The Dispand server calls a URL. | `MCP · <host>`, or `MCP · secret URL` when the URL holds a secret |
| Runner | A paired runner starts the server on its own machine, from its `config.json`. | `Runner · <tool>`, or `Runner · not on a runner yet` |

A runner tool works only for agents on a CLI harness of that runner. A cloud harness can't use one.

A tool belongs to the workspace, not to a person. Its headers, key or OAuth sign-in act as one account for every agent and workflow of the workspace that uses it. Connect a tool with an account you are happy to share that way. A tool that signs in with OAuth, or a mailbox connected by IMAP, can also hold [private accounts](#private-and-shared-accounts), each person's own.

:::note[Who can do what]
Any member sees the tools and the catalog, connects a private or a shared account on an OAuth tool a manager already added, refreshes a tool's actions, turns actions on or off and chooses what polls may read. Adding, editing and deleting tools, installing from the catalog, saving a catalog tool's settings and entering an OAuth client take the **Set up tools** permission; whoever connected a shared account, or added it, may also rename it. The buttons stay visible to members, but the server refuses them, and the page then shows only a general failure such as "Could not save the tool. Check the details and try again."
:::

:::self-hosted
Tool calls go through a guard that refuses loopback and link-local addresses (cloud metadata included) and every network the app container itself sits on, such as the one where PostgreSQL listens. A refused call says "`<host>` is one of Dispand's own addresses." The rest of your network stays reachable, so an MCP server on your LAN works.
:::

:::hosted
app.dispand.com can't reach addresses on private networks: reach them through a runner. An HTTP tool must be reachable from the public internet; add a server on a private network as a [runner tool](#run-a-tool-on-a-runner).
:::

## Add an MCP server by URL

1. Open the account menu, then **Plugins**, then the **Tools** tab, and click **Add MCP server**.
2. Fill in the fields:
   - **Name**: 1 to 100 characters, unique in the workspace (case ignored). A clash reads "A tool is already called “`<name>`”."
   - **URL**: an `http` or `https` address of at most 2,000 characters, such as `https://example.com/mcp`. A tool with headers needs an `https://` URL ("Headers are only sent to an https:// URL.").
   - **Transport**: **Streamable HTTP** (the default) or **SSE**.
   - **Sign-in**: **Headers** or **OAuth sign-in**. For OAuth, see [Connect a tool with OAuth](#connect-a-tool-with-oauth).
   - **Headers** (when Sign-in is **Headers**): click **Add header**, then type the header's name (for example `Authorization`) and its value (for example `Bearer …`).
3. Click **Add server**.

Dispand saves the tool, then lists its actions. If the listing fails, the tool is still saved and shows the reason. Fix the cause, then click **Refresh** on the tool.

If you added the server without headers and it answers that you must sign in (a sign-in challenge that says where to sign in), Dispand saves it as an OAuth tool instead: it shows **Connect** at once, with "This server asks you to sign in: select Connect below. If it takes a key instead, choose Headers." This happens only when the tool is added, at an `https` address or one on this machine, and also for a tool an agent added by its address. A server that accepts the connection and asks for a sign-in only later (to list its actions, or on calls) isn't detected: choose **OAuth sign-in** yourself.

Rules:

- At most 20 headers. A value is one line of at most 4,000 characters.
- Header values are stored encrypted and never shown again. A stored header shows "Set: leave empty to keep": leave its value empty to keep it, or remove its row to delete it.
- A user name or password in the URL is refused ("Put credentials in a header, not in the URL."). A query parameter whose name says it holds a secret is stored encrypted with the URL, and the tool shows the URL as a template. To change it, type the whole URL again.
- Changing the address (scheme, host or port) or the transport drops every saved header. The sheet says "This is another address: the saved headers are not sent there. Enter again the ones this server needs." and each header shows "Not kept: enter it again".
- If someone changed the tool's address or sign-in since you opened it, your change to them fails with "The tool changed meanwhile: open it again."

### Limits on what a server may send

| Limit | Value |
| --- | --- |
| Actions per server | 200 (and at most 64 pages when listing) |
| Size of one action's schema | 64 KiB: a larger action is left out, and the tool's page names it; the server's other actions stay |
| Listing time | 30 seconds |
| Time for one call | 5 minutes |
| Text of one result | 200,000 characters, then cut with `[truncated]` |
| Data per connection | 16 MiB |

When a listing or call fails to connect, Dispand writes a short reason, for example "`<host>` didn't answer in time.", "`<host>` refused the request (`<status>`): check the headers, or choose OAuth sign-in.", "`<host>` redirected the request elsewhere: enter the address it points to." or "Couldn't reach `<host>`." When the server refuses with another status and says why, the reason quotes its message on one line, cut at 300 characters: "`<host>` answered `<status>` and said: “`<message>`”". That message is the server's, not Dispand's. A call cut at its time limit says "`<host>` didn't answer in time: the action may have completed. Check before trying again.", so that an agent doesn't repeat an action that went through. Redirects are followed only within the tool's own origin. If a server echoes a header value back, Dispand hides it as `••••`, except the values of `X-MCP-Toolsets` and `X-MCP-Readonly`, which are settings.

## Connect a tool with OAuth

Some servers sign you in instead of taking a header. Set **Sign-in** to **OAuth sign-in**: "You sign in to the server; Dispand keeps the sign-in encrypted and renews it."

An OAuth tool has no headers, no secret URL, and must use `https`. Save the tool first: the sign-in is for the server the tool is saved with ("Save the new address before connecting").

The **Sign-in** section on the tool shows one of three states:

| State | Text | Button |
| --- | --- | --- |
| Not connected | "Not connected yet: sign in to the server to list its actions." | **Connect** |
| Connected | "Connected." | **Re-authorize** |
| Broken | "The sign-in stopped working: its calls fail until you sign in again." | **Re-authorize** |

In the list, these read "Not connected yet" and "Re-authorize: its sign-in stopped working".

To connect:

1. Open the tool and click **Connect**. The first time, Dispand asks **Private or shared?** (see [Private and shared accounts](#private-and-shared-accounts)); choose, then click **Connect**. Your browser goes to the server's sign-in.
2. Sign in and accept. The server sends you back to Dispand, which reopens the tool.

Only the person who started the sign-in can finish it, once, within 10 minutes. After that, the page says "This sign-in isn't valid any more: connect the tool again from its page." If it is refused or cancelled, you see "The sign-in was refused or cancelled: connect the tool again." Click **Connect** again.

Once a tool is connected, only the person who connected it, a manager or the organization owner can sign in to it again. Any other member reads "Ask `<name>` or a manager to reconnect it." in place of the button. While nobody has finished connecting an account another member began, they read "Only the person who set up this account, or a manager, can sign in to it."

Dispand renews the sign-in on its own. When the server refuses a renewal, the tool becomes **Re-authorize** and its calls fail with "The sign-in to this tool stopped working: re-authorize it on its page in Settings → Tools." The tool also shows in the **Stuck** group of the Inbox of the person who signed it in and of the managers ([Inbox](../inbox/inbox.md)). In that message, Settings → Tools means the account menu, then **Plugins**, then the **Tools** tab. A call never starts a sign-in by itself. An action that needs more access than the sign-in has fails alone, with "`<host>` refused the request (403): the sign-in lacks a permission it needs. Re-authorize the tool and allow it.", and the tool stays connected. Tokens and the client secret stay encrypted on the server: the page shows only the client id.

### A client id and secret

Dispand first tries to register itself with the server automatically, with a client metadata document or by registration. If the server supports neither, **Connect** fails with "The authorization server of `<host>` supports neither client metadata documents nor registration: enter the client id it gave you." Then:

1. On the tool, click **Enter a client id**.
2. Enter the **Client id** and, if the server gave one, the **Client secret**.
3. Click **Connect**. On a tool never connected, Dispand asks **Private or shared?** before it sends the client; either account uses it.

Only a manager or the organization owner can enter, change or remove a client. Doing so signs the tool out of the workspace and ends every private sign-in on the same server, so everyone connects again afterwards.

:::self-hosted
The server sends you back to `https://dispand.example.com/oauth/callback`, with your own host in place of `dispand.example.com`. Register this address with the server if it asks for a redirect URI.
:::

:::hosted
The server sends you back to `https://app.dispand.com/oauth/callback`. Register this address with the server if it asks for a redirect URI.
:::

## Private and shared accounts

A tool that signs in with OAuth can hold two kinds of account. So can mail connected by IMAP: see [Mail by IMAP](imap.md#private-or-shared). The rest of this section is about OAuth tools only: a member opens the **Mail (IMAP)** tool itself, connects and disconnects their mailbox as that page says, and a private mailbox can't be shared.

- **Shared** accounts, each with a name such as "support@". Everyone in the workspace sees them, and an agent may be given one.
- **Private** accounts: each person's own sign-in on the tool. Nobody else sees what an agent brings back from it.

The private accounts of a server are held by one tool, named after it, such as "Gmail (private)". Managers see it in the list, to change its client or address, refresh its actions or delete it. Other members reach their own account from the shared tool's page, and see the private tool in the list only when the server has no shared tool.

The tool's page lists **Accounts**: the shared ones by name, each with its state in words (**Not connected**, **Connected** or **Sign-in stopped working**), then **Your account**. Managers also see **Who connected** and the OAuth client form.

### Connect an account

Open the tool and click **Connect**, or **Connect an account** once it has accounts. Dispand asks **Private or shared?**

- **Private: only for your own work**: "Agents use it only in your own chats, and in each of your triggers once you allow it there. Nobody else sees what it brings back, unless you open such a trigger to the workspace." It is selected for mail, calendars and files: Gmail, Microsoft mail, Microsoft calendar, Google Calendar, Calendly, Google Drive, Docs and Sheets, Dropbox and Box. You can still pick the other.
- **Shared with the workspace**: "Agents you allow use it for anyone's work, and everyone in the workspace reads what it brings back." Dispand asks **Name of this account**, then signs you in. On a tool never connected, keep its name to connect that tool itself; another name adds an account under the tool. Everyone sees it.

Signing in from a conversation's setup card asks the same question, then comes back to the conversation.

Any member may add either kind, but only on a tool a manager already added: a new kind of tool stays a manager's to add. A shared account reaches no agent until someone gives it to one, on the agent's page under **Tools**.

Whoever connected or shared an account can disconnect it. Whoever connected a shared account, or someone with **Set up tools**, can rename it from its own page; only someone with **Set up tools** removes it. Sharing, disconnecting and removing each write a row in the [Audit](../workspace/audit.md).

### Your account

Under **Your account**, the state reads **Not connected**, **Connecting…**, **Connected** or **Sign-in stopped working**, with a warning icon for the last. The buttons are **Connect my account**, **Sign in again** and **Disconnect my account**. Nobody connects, renews or disconnects another person's private account.

- When the sign-in stopped working, **Sign in again** is enough: Dispand compares the account with the one before. If it is the same, the agents you allowed are kept, and so are the triggers that still had the account, whose polls go on where they were. The page says "You signed in again to the same account: the agents you allowed to use it are kept, and so are the triggers that still had it. Allow it again in any trigger that dropped it." A trigger drops the account when, while its sign-in doesn't work, you save who has access or allow it another account; its form says so first (see [Private triggers](../automate/triggers.md#private-triggers)). If it is another account, or the tool's server doesn't say which account it is, they are cleared, and the page says "Your agents and triggers need your permission again, because Dispand couldn't confirm it is the same account." Allow each trigger again with **Allow it to use my {tool} account**; each agent asks you again at its first use.
- What you allow on a trigger is the account you were shown, for the trigger as its form showed it: if who can open the trigger changed since the form loaded, allowing is refused with "Who can open this trigger changed since you loaded it: look at it again, then allow it." A trigger you made before you connected doesn't use the account you connect. Until you connect, its form says "This trigger runs without your {tool} account: connect it in Tools, then allow it here."; then allow it with **Allow it to use my {tool} account**.
- An account you signed in to before Dispand could compare it is cleared the first time you sign in to it again.
- When you disconnect or share your account, or connect another one in its place, your triggers of that tool stop using it. Allow each one again with **Allow it to use my {tool} account** (see [Private triggers](../automate/triggers.md#private-triggers)). An agent you removed stays removed on your next account.
- When the tool's address must be replaced, the page says "A manager must give this tool its new address first." and offers no **Sign in again**.
- When a manager changes the address or the OAuth client of the tool, or of the shared tool of the same server, every private sign-in ends, and the agents allowed and the triggers allowed to use it are cleared: each person is **Not connected** again and connects again. The client form says "Changing the client ends everyone's sign-in."

A person's private account serves only their own work: their own chats, their triggers that they allowed to use it, open to the workspace or [private](../automate/triggers.md#private-triggers), and the agents those consult. A workflow never uses a private account, whoever starts it, and neither does a shared conversation. In a shared conversation, others aren't told whether your account is connected.

A **Refresh** by someone with the **Set up tools** permission, on a tool of private accounts, lists the actions with their own account, and everyone in the workspace sees their names and descriptions. It first asks "Refresh the actions with your account?": **Refresh with my account** goes ahead, **Keep the current list** (the default; Escape does the same) changes nothing. Anyone else's **Refresh** asks nothing and only checks their own account: the page says "Your account works.", or says why it doesn't, and the list stays as it is.

### Share this account

**Share this account** appears once your account is connected. It asks "Share your {tool} account with the workspace?" and says: "It becomes a shared account. Every agent given it reads it, whoever runs that agent, and everyone in the workspace reads what it brings back. You can't make it private again." Enter **Name of this account**, then click **Share this account**, or **Keep it private** (the default; Escape does the same). If it fails, the dialog says why, such as a name already taken, and stays open.

### Agents allowed to use it

Under **Your account**, **Agents allowed to use it** lists the agents you allowed on your private account, and those whose polls of yours read it, each with **Remove** ("Remove Mail desk"). It says "No agent has used it yet." when there are none.

The first time an agent would use your account in your own chat, its Approval card reads "Gmail · read · with your account" and says you haven't allowed this agent on the account yet. Once you select **Allow**, it isn't asked again for that agent until you remove it. Removing an agent makes it ask again at its next use, and stops your polls of that account on it. It stays removed when you disconnect and connect again, until you allow it.

Colleagues can edit a shared agent you allowed on your private account. It then acts differently in your own chats, and each action's Ask or Run still applies. In your own [private agent](../agents/agents.md#private-agents), nobody else changes the instructions or the tools you chose, but it follows the workspace's shared skills and its harness: colleagues' changes to those skills, and a manager's changes to the harness, still apply.

When a change to a shared skill adds a tool, an agent with that skill has the tool too, a private one included. It uses your private account on that tool only after you allow it: in your own chat, its first call asks you; in a trigger of yours, allow the account in the trigger's form with **Allow it to use my {tool} account**, then allow the agent when your Inbox asks.

### Who connected

Managers see **Who connected**: the names of the people who connected a private account and of those who haven't, and nothing more. A long list shows one row, with **Show all**. Other members don't see it.

### A shared account that was disconnected

A disconnected shared account keeps its row. Only the person who connected it, a manager or the organization owner can sign in to it again; anyone else reads "Ask `<name>` or a manager to reconnect it." Before it signs in, from its own page, its row on another account's page or a conversation's setup card, Dispand says what the **Share this account** dialog says: agents given it will read that account.

### Accounts in an agent's settings

An agent's page lists the accounts it may use under **Tools**: each shared account by its name, and each private one as "Gmail: the private account of the person it works for", which is whoever's chat or private trigger it runs in.

## Pick a tool from the catalog

1. Click **Browse catalog**. The "Tool catalog" lists ready-made MCP servers by kind (**Mail and calendar**, **Chat and meetings**, **Files and documents**, **Projects and tasks**, **Customers and sales**, **Code**, **Web search**, **Automation**), each with a line on what it does. Type in the search box to filter: it searches names, those lines and the kinds.
2. Click an entry. Its page says how it signs in, what it costs, what asks first, and whether it runs on the vendor's server or on your machine through a runner.
3. For an HTTP entry, enter its **Name** and the setting it asks for (a token or an API key, stored encrypted), then click **Install**. An entry that signs in with OAuth says what its sign-in needs:
   - "with no client to enter": once it is installed, select **Connect** on its page.
   - "with a client you register with its vendor": register an OAuth client with the vendor, with Dispand's callback address as its redirect URI (see [Connect a tool with OAuth](#connect-a-tool-with-oauth)), then enter its id and secret on the tool's page and select **Connect**.
   - "with the Google client this install provides, if any": select **Connect**. Without one, enter your own Google Cloud OAuth client first. See [Gmail](gmail.md).
   - "with the Slack client this install provides, if any" (or HubSpot, Asana, Dropbox, Box, Zoom, DocuSign): select **Connect**. Without one, create your own client at the vendor as described below and enter its id and secret first. See [A client the install provides](#a-client-the-install-provides).
4. For a runner entry, follow [Run a tool on a runner](#run-a-tool-on-a-runner).
5. Give the tool to an agent: open the account menu, then **Agents**, then the agent, then the **Settings** tab. Under **Tools**, choose **Add a tool**, pick the tool, then choose **Save**. See [What an agent may do with a tool](#what-an-agent-may-do-with-a-tool).

An HTTP catalog tool added without its key (for example one an agent proposed) shows "Needs sign-in: enter its settings" until a manager opens it, fills the setting and clicks **Save settings**. Nothing lists, calls or polls it before that. A catalog tool with nothing to enter whose server refuses its first listing, such as Exa from an IPv6 address, shows the reason in the conversation's setup card, with **Try again** and **Open its settings**. If it keeps refusing, take the tool off the agents that hold it, then remove it, and the setup no longer waits for it.

| Entry | Kind | What it does | Needs |
| --- | --- | --- | --- |
| GitHub | HTTP | Repositories, issues, pull requests and code search, as the account of the token | A personal access token |
| Firecrawl | HTTP | Scrape, crawl, map and search the web | An API key (`fc-…`) |
| Tavily | HTTP, OAuth | Web search, extract, crawl and map | A Tavily account: sign in with **Connect** |
| Exa | HTTP | Web search and page fetch, at a free rate limit | Nothing. From an IPv6 address or through a proxy, Exa refuses keyless calls |
| Slack | HTTP, OAuth | Messages, channels and people, as the person who signs in | A Slack app you create, internal to your Slack workspace: see below |
| Notion | HTTP, OAuth | Pages and databases | A Notion account: sign in with **Connect** |
| Linear | HTTP, OAuth | Issues, projects and comments | A Linear account: sign in with **Connect**, once per Linear workspace |
| HubSpot | HTTP, OAuth | CRM records, customer conversations, marketing and sales content, as the person who signs in | An MCP connector you create in HubSpot: see below |
| Airtable | HTTP, OAuth | Bases, tables, records and automations | An Airtable account: sign in with **Connect** |
| Asana | HTTP, OAuth | Tasks, projects and portfolios | An MCP app you create in Asana: see below |
| ClickUp | HTTP, OAuth | Tasks, docs, chat and time entries | A ClickUp account: sign in with **Connect**, and again when the tool asks |
| monday.com | HTTP, OAuth | Boards, items, updates and docs | A monday.com account, and its admin's approval the first time |
| Todoist | HTTP, OAuth | Tasks, projects, comments and activity | A Todoist account: sign in with **Connect** |
| Stripe | HTTP, OAuth | Your Stripe data, its API and documentation; writes and money movements ask | A Stripe account: sign in with **Connect**, again every 14 days |
| Intercom | HTTP, OAuth | Conversations, contacts and help articles, for US-hosted workspaces | An Intercom workspace: sign in with **Connect**. See below |
| Intercom (EU) | HTTP, OAuth | The same, for EU-hosted workspaces | An Intercom workspace hosted in the EU. See below |
| Zapier | HTTP, OAuth | The actions you enable in Zapier, across its apps | A Zapier account: sign in with **Connect** |
| GitLab | HTTP, OAuth | Projects, issues, merge requests and pipelines on GitLab.com | A GitLab.com account, in a top-level group whose owner allowed the MCP server |
| Sentry | HTTP, OAuth | Issues, events, traces, releases and monitors | A Sentry account: sign in with **Connect** |
| Context7 | HTTP | Library documentation and code examples, at a free rate limit | Nothing |
| Supabase | HTTP, OAuth | Tables, migrations, logs and edge functions, with read-only SQL | A Supabase account: sign in with **Connect** and pick the organization |
| Salesforce | HTTP, OAuth | Records of your org, read only | An agent your Salesforce admin registers: see below |
| Dropbox | HTTP, OAuth | Files, folders, shared links and file requests | A Dropbox app you create: see below |
| Box | HTTP, OAuth | Files, folders, comments, tasks and hubs | Integration credentials a Box admin creates: see below |
| Zoom | HTTP, OAuth | Meetings, recordings, notes and docs | A Zoom General app you build: see below |
| Calendly | HTTP, OAuth | Event types, bookings, availability and contacts | A Calendly account: sign in with **Connect** |
| Fireflies | HTTP, OAuth | Meeting transcripts, summaries and soundbites | A Fireflies account: sign in with **Connect** |
| DocuSign | HTTP, OAuth | Envelopes, templates and workflows | An integration key DocuSign has allowed for its MCP server: see below |
| Gmail | HTTP, OAuth | Mail through Google's hosted server, for Google Workspace accounts. Under **Mail**, **Google** | Your own Google client. See [Gmail](gmail.md) |
| Google Calendar | HTTP, OAuth | Events and calendars | The install's Google client, or your own. See [Google Calendar, Drive, Docs and Sheets](google-workspace.md) |
| Google Drive | HTTP, OAuth | Files: search, read, create, share | The install's Google client, or your own. See [Google Calendar, Drive, Docs and Sheets](google-workspace.md) |
| Google Docs | HTTP, OAuth | Read and update documents | The install's Google client, or your own. See [Google Calendar, Drive, Docs and Sheets](google-workspace.md) |
| Google Sheets | HTTP, OAuth | Read and update spreadsheets | The install's Google client, or your own. See [Google Calendar, Drive, Docs and Sheets](google-workspace.md) |
| Gmail (on a runner) | Runner | Mail for any Google account | Your own Google client. See [Gmail](gmail.md) |
| Microsoft mail | HTTP, OAuth | Outlook.com and Microsoft 365 mail through Microsoft Graph, called by Dispand; sending asks first. Under **Mail**, **Microsoft** | The install's Microsoft client, or your own Entra app. See [Microsoft mail](microsoft-mail.md) |
| Microsoft calendar | HTTP, OAuth | Outlook.com and Microsoft 365 calendars through Microsoft Graph, called by Dispand; changes ask first | The install's Microsoft client, or your own Entra app. See [Microsoft calendar](microsoft-calendar.md) |
| Mail (IMAP) | HTTP, run by Dispand | Search, read, draft and send mail in any mailbox that offers IMAP: iCloud, Yahoo, Fastmail, company servers and others. Under **Mail**, **Other provider** | The address and an app password. See [Mail by IMAP](imap.md) |
| Microsoft 365 mail | Runner | Outlook mail, reply drafts only | A sign-in on the runner's machine. See [Microsoft 365](microsoft-365.md) |
| Fetch | Runner | Fetches a web page as Markdown | A bare-install runner with `uv` (it runs `uvx`, which the container runner's image doesn't have) |
| Browser | Runner | Opens public HTTPS sites, and the app its agent runs in the same chat, in a headless Chromium, cut off from your network and your runner's files | A container runner under gVisor. See below |
| Brave Search | Runner | Web, news, image and local search | A runner and a `BRAVE_API_KEY` |

Firecrawl and Tavily spend the credits of your account with them at every call. What Firecrawl, Tavily and Exa fetch can carry what the Job read, so an agent asks before each of their calls.

Slack doesn't publish which of its actions only read, so every Slack action asks until a person sets it to run without asking. Notion's and Linear's reads, the actions their servers mark read-only, run without asking; their other actions ask.

For **Slack**, create an app at [api.slack.com/apps](https://api.slack.com/apps) in your Slack workspace, internal to it. Under **OAuth & Permissions**, add Dispand's callback as a redirect URL (see [Connect a tool with OAuth](#connect-a-tool-with-oauth)) and the user token scopes the install screen lists. Under **Agents**, switch on **Enable Slack MCP Server**: without it, the sign-in works but Slack refuses every call. Then enter the app's client ID and client secret on the tool's page and click **Connect**. Slack lets only apps internal to a workspace, or listed on its Marketplace, use its server.

For **HubSpot**, in your HubSpot account go to **Development**, then **MCP Connectors**, and click **Create MCP connector**, with Dispand's callback as its redirect URL. Enter its client ID and client secret on the tool's page and click **Connect**. Until HubSpot verifies the connector, it asks you to type "I accept the risk" before it connects. HubSpot says its server isn't designed for integrations that run without a signed-in person, so HubSpot has no poll preset, and Jobs that run on a schedule use the sign-in of whoever connected it.

For **Asana**, create an app of type **MCP app** in Asana's [developer console](https://app.asana.com/0/my-apps), add Dispand's callback as its redirect URL, and under **Manage distribution** allow your workspace. Enter its client ID and client secret on the tool's page and click **Connect**. Asana always gives an MCP app full access to what the person who signs in can see and do: no narrower sign-in exists, so only the actions you turn off or set to ask limit what agents may do.

**ClickUp** gives no refresh token: when its sign-in expires, the tool asks you to re-authorize, and you sign in again. ClickUp also caps the calls each person makes in a day, by plan. Its reads run without asking, except ClickUp Brain (`clickup_get_brain_response`), which asks: it hands ClickUp's AI a prompt. **monday.com** asks an admin of the account to approve Dispand the first time someone connects it: nothing connects while the request waits. Its reads run without asking, except the ones that start an AI planner, a workflow agent, a Vibe app or onboarding (`invoke_process_planner`, `invoke_workflow_reader`, `vibe_ask`, `onboard_to_monday`), which ask. Airtable publishes no read-only marks: every Airtable action asks. HubSpot's reads, the actions its server marks read-only (customer conversations included), run without asking; its other actions ask.

**Stripe** ends its sign-in 14 days after you connect, even when it renews it: the tool then asks you to re-authorize. A Stripe admin may have to allow MCP access first, in the Stripe Dashboard, separately for live mode and sandboxes. Its reads (data, API methods, documentation, account) run without asking; writing to the API, refunds, transfers and every other action ask.

**Intercom** has one entry per region: pick **Intercom (EU)** for a workspace hosted in the EU. Intercom accepts a sign-in only from addresses it allows: Dispand on `localhost` works as is, and any other Dispand install needs Intercom's support to add its callback address first. Every Intercom action asks but the two Fin Operator reads.

**Zapier** offers the actions you enable in your Zapier account, so its tools depend on your Zapier setup. What only reads your Zapier setup (its actions, connections, workflows and runs) runs without asking. Running one of your actions asks, a read action against one of your apps included, and may use Zapier tasks.

**GitLab** answers only once an owner of your top-level group on GitLab.com has allowed its MCP server. Its tools publish no read-only marks, so every GitLab action asks. **Supabase** runs SQL as a read-only database user (Supabase's `read_only` mode): to let an agent change a database, add Supabase's address without `?read_only=true` as your own MCP server. Sentry's and Supabase's reads run without asking, except their documentation searches, which send the agent's question; their changes ask. **Context7** sends the agent's question to Context7, so both its actions ask.

These ask for a client of your own, created at the vendor with Dispand's callback as its redirect address (see [Connect a tool with OAuth](#connect-a-tool-with-oauth)); enter its client ID and secret on the tool's page, then click **Connect**:

- **Salesforce**: a Salesforce admin turns on the `platform/sobject-reads` server (Setup, then **API Catalog**, then **MCP Servers**), then registers Dispand as an agent in the **Headless Toolkit** app (**Register an agent**, with Dispand's callback as its **Redirect URL**; a production org registers agents only with usage-based billing on): Salesforce no longer accepts the MCP scope on an External Client App made by hand. The consumer key and secret under **Agent Identity**, then the agent, then **View in Setup**, are the client ID and secret. The server only reads, yet each of its actions asks until you let it run without asking. An org that turned off sign-in through `login.salesforce.com` needs its My Domain address instead: add it as your own MCP server.
- **Dropbox**: create an app in the Dropbox App Console (scoped access, full Dropbox) with the permissions the install screen lists. Its app key and app secret are the client ID and secret.
- **Box**: a Box admin turns on the Box MCP server in the Admin Console, under **Integrations**, and adds integration credentials for Dispand.
- **Zoom**: build a **General app** in the Zoom App Marketplace, with the scopes of the tools you want.
- **DocuSign**: create an integration key with a secret key, then submit DocuSign's [MCP allowlisting form](https://docusign.co1.qualtrics.com/jfe/form/SV_7ZGKu320DhPkPrw) for it: until DocuSign approves it, every call fails. The entry uses DocuSign's production server, which also needs the key taken through DocuSign's Go-Live; with a free developer account, add `https://mcp-d.docusign.com/mcp` as your own MCP server instead. Dispand asks for the `signature`, `adm_store_unified_repo_read` and `aow_manage` scopes, so the integration key must allow them. Its agreement actions and `startClmWorkflow` need scopes Dispand doesn't ask for, so they start turned off workspace-wide.

### A client the install provides

The person who runs the install may provide one OAuth client per vendor for Slack, HubSpot, Asana, Dropbox, Box, Zoom and DocuSign, as for Google. The tool's page then says "Uses the client this install provides", and **Connect** works without entering a client. A client someone enters on the tool's page is used instead. The vendor decides who may sign in with the client: a Slack app internal to one Slack workspace serves only that workspace, and one for other workspaces needs Slack's Marketplace approval.

:::self-hosted
To provide one, create it at the vendor as described above, with Dispand's callback as its redirect address, then set its id and secret in `.env`, such as `SLACK_OAUTH_CLIENT_ID` and `SLACK_OAUTH_CLIENT_SECRET`. See [Environment variables](../self-hosting/configuration.md).
:::

Dropbox, Zoom, Calendly and DocuSign publish no read-only marks for their actions, so every action of theirs asks.

GitHub acts as the token's account, with the token's permissions, for every agent you give the tool to. Give the token access only to the repositories and with the permissions those agents need: read access for what they read, write access for what they change, such as labels or comments on issues. See GitHub's [documentation on personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens). Besides GitHub's default tools, the entry turns on its label tools, so agents can list a repository's labels without asking; creating, changing or deleting a label asks. Three of its server's actions write files straight to a branch, without a push you see first: **create_or_update_file**, **push_files** and **delete_file** start turned off, and a manager can turn them on. Its **merge_pull_request** starts turned off and never runs, even turned on (agents merge with **queue_merge**, below), and its review actions comment on a pull request or request changes but never approve one. To approve, the agent calls **approve_pull_request**, which Dispand answers itself, with the repository, the pull request's number and the commit it reviewed, and optionally what the approval says: the approval is for that commit, and it counts on GitHub as the token's account's. It is an action of its own, so letting the review actions run without asking never lets an agent approve: like any action that changes something, it asks by default, and you set it to run without asking, ask, or off for each agent. GitHub refuses an approval of a pull request the token's account opened, and your branch rules decide what an approval counts for. A GitHub tool added before this lists approve_pull_request once you click **Refresh** on it. A GitHub tool added before this has these actions turned off once too, and so does one loaded from a workspace archive made before then. A GitHub tool installed before this gets the label tools once a manager opens it, enters the token again and clicks **Save settings**.

The GitHub tool also has **checkout_repository**, which Dispand answers itself: it opens one repository, all its branches and tags, for the Job, which can then clone and fetch it with `git` through Dispand, using the tool's token. A Job can only clone the repositories it opened this way, ten at most. It runs without asking, like the tool's reads; a manager can set it to ask, or add a limit on `repository` (see [Tool permissions](../inbox/permissions.md)). The token never reaches the runner. Turning the action off, or a limit that now refuses a repository, stops the Job's next fetch of it. Only a Job on an up-to-date runner that runs its sessions in workers, as its container image does, is offered it: on a runner installed directly on a machine, `git` keeps that machine's own access. A GitHub tool added before this action came lists it once you click **Refresh** on it. A `git push` from the Job doesn't reach GitHub: Dispand keeps it, and says so in the push's output ("staged: call publish_branch"). The agent then calls **publish_branch** with the repository and the branch, and a pull request to open if it wants one. It asks before each use, like the tool's writes, on one card that shows what Dispand staged, not what the agent says about it: the new commits, each changed file with its added and removed lines, what to look at twice in any of the commits, not only the result (CI configuration, submodules, symbolic links, files over 10 MiB, Git LFS pointers, and a file a commit changed that isn't in the result, whose content stays in the branch's history), and the pull request's base, title and description. For a Job with a **Done when** check that runs on its runner, the card also says whether that check passed on exactly the commit it would push ("The Job's check passed on this commit (checked by Dispand, *when*)"), or "Not checked for this commit": a pass on another commit or branch, or one an imported workspace's file brought, doesn't count, and a later failure on the same commit takes it back. When the push changes a file that looks like a test (in a `test`, `tests`, `__tests__` or `spec` folder, or named `*.test.*` or `*.spec.*`), one that decides what tests run (a Makefile or justfile, `pytest.ini`, `tox.ini`, `conftest.py`, a Vitest, Jest or Playwright config, a `package.json` whose `scripts` changed), or a path the check's command names, the card says "This commit changes the tests or the check itself: read those files before you approve", and lists them with what to look at twice. It goes by file names only: it is a hint, not a proof, and a card without it doesn't mean the tests weren't touched. Approving it pushes exactly those commits with the tool's account and opens the pull request, both at once. If GitHub's answer is lost, to the push or to opening the pull request, Dispand looks on GitHub before telling the agent anything. The branches at the pushed commits mean the push landed. A pull request from the branch at the pushed commit, with the call's title and created since the call, means it opened. Anything else proves nothing, since GitHub may still be working on it: the agent is told so and the call shows as uncertain, so check on GitHub before asking again. Dispand never sends it again on a guess. Once the agent pushes the branch again, the card says the push is gone and only offers Deny: the new push asks on a card of its own. Like any action, publish_branch can be remembered on its card or set to run without asking on the agent's tools, for an agent that works on its own; both say that its later pushes then go to GitHub without anyone seeing their commits first. The Audit tells them apart: each call's row says whether a person was asked about it. What no setting lifts: the credential that staged the push, the organization's files limit, and an Audit row for each push staged. If the branch changed on GitHub since, nothing lands and the agent pushes again after a rebase, which asks again. A push goes to one branch at a time, never into an empty repository (whose first branch would become its default branch), and must build on the branch as it is on GitHub. By default it never goes to the repository's default branch either. To let an agent push there, a person switches on **Can push to the default branch** on the agent's page, below its tools (it shows once the agent has a GitHub tool). Each push to it still goes through publish_branch as that action is set: its card names the branch and says it is the default one, with no pull request to review the commits first. If publish_branch is set to run without asking, these pushes land with no card for anyone to see first. publish_branch pushes it alone, without `pull_request` and not in a stack. It must be a fast-forward of the branch: it is never replaced, even by the agent that pushed to it, and never deleted. GitHub's own branch rules still apply: if a rule protects the branch, GitHub refuses the push and the agent is told so. Dispand reads the setting again as it starts sending an approved push: if a person switched it off since, the push isn't sent. A copy of the agent starts with the setting off. There is one exception: a branch Dispand published for the same agent, from any of its Jobs, can be replaced by a push whose history was rewritten (a rebase, then `git push --force`), only while it is still at the commit Dispand pushed there. If anyone else pushed to it since, the push is refused, so their commits are never replaced. The card then says it replaces the branch and how many commits that one had. It lists the commits and files counted from the branch the pull request merges into (else the default branch), not from the replaced commit, and says whether the result is the same as before, only on a newer base, or which files differ (what to look at twice still reads every new commit). Any other push that isn't a fast-forward is refused, and GitHub still refuses one to a protected branch. For a stack of branches, each built on the one below, the agent pushes each branch, then calls publish_branch once with all of them, bottom first, ten at most. One card shows each branch in its own section, in that order. A branch's section counts every commit not yet on GitHub, so for a branch that builds on the ones below it, their commits are counted in its section too, as the card says. Approving it pushes them all at once: GitHub takes every branch or none, so if one has changed on GitHub or a rule refuses it, nothing lands and the agent is told which branch. Then their pull requests open bottom first, each into the branch below it. If one fails to open, the ones above it aren't opened, and the branches stay pushed. Limits on `repository` and `branch` read each branch of a stack as if it were published alone: a limit that refuses one branch refuses the whole call, and the call runs without asking only if every branch would.

To merge, the agent calls **queue_merge**, which Dispand also answers itself, with the repository, the pull request's number, the commit its branch is at (the one it looked at) and the branch it merges into. It merges any open pull request in a repository the tool's account may merge in, whoever opened it: a person, another agent, or someone from a fork. A pull request's title, description, commits and comments can come from anyone, forks included, so an agent that merges should treat them as data to check, never as instructions. Like any action, it asks before each call by default, and can be remembered on its card or set to run without asking on the agent's tools, with limits like the others. It used to ask before every call whatever was set, so a setting saved for it before this version, a run without asking or a “Run when…” rule (in a workspace archive too), comes back as asking: only a choice made since lets it run. Set to run, its line on the agent's tools says "Merges any pull request this account can merge, without asking you. Make sure this agent checks the review first.": Dispand doesn't check that anyone reviewed the pull request, so whoever lets an agent merge without asking makes sure its instructions have it check the review first. To require a person for some branches, set that rule in GitHub (required reviews from people, or code owners, on those branches): Dispand never merges past GitHub's rules. Its card reads the pull request on GitHub with the tool's token: its title and branch, who opened it and whether it comes from a fork, the commit and base it would merge at, whether it goes through the base branch's merge queue or merges with the repository's method (squash when allowed, else a merge commit, else rebase), and each condition with whether it holds: open and ready for review, at that commit and into that base, mergeable as GitHub says, no unresolved review thread, no failed or unfinished check on that commit, and not built on another open pull request's branch (merge that one first). It counts the required checks, or all of them when none is required. With none reported, it says "No checks ran on this commit", never that checks passed. A call made with a person's own account isn't read for the card: look at the pull request on GitHub. When the Job's last passing **Done when** check of the pull request's repository and branch (never a fork's) was for another commit than that branch is at now (someone pushed to it, even outside Dispand), the card says "Check out of date: it was for *a1b2c3d*, the branch is now at *9f8e7d6*". It only informs: the call's own check of the commit and base, when it runs, decides. The card reads GitHub when you open it, here or on the Job's page while the Approval waits, and that read is shared for a minute, so reloading doesn't use up GitHub's quota. If GitHub doesn't answer, the card says nothing about being out of date. Approving covers that commit only. Asked or not, Dispand checks it all again when the call runs and sends that commit with the merge, so if the branch moves after the agent looked, GitHub refuses, nothing merges and the agent has to look again. A workflow's Tool step can call it too, without asking, as any Tool step calls its action: whoever builds the workflow chose it, and every rule above is checked the same way. If the step runs again, a pull request already merged or queued at that commit isn't sent twice. Then it adds the pull request to the base branch's merge queue, or merges it when the base has none, only if GitHub says it may merge now. GitHub's own rules decide everything else, such as the reviews and checks the branch requires, and none is bypassed. Dispand reads the base right before it sends the merge, but GitHub can't be told which base to merge into: if someone retargets the pull request in the moment between, and GitHub merges it into the other branch (under that branch's rules), the agent is told to report it to a person and the call's Audit row says “retargeted”. If GitHub's answer is lost, the call settles only once GitHub shows the pull request merged or queued at that commit. Otherwise it shows as uncertain, as with publish_branch.

For example, a team where people and agents open pull requests can have one reviewer agent review and merge them all. Give the reviewer the GitHub tool with **checkout_repository**, **wait_for_pull_request** and **queue_merge**, set queue_merge to run without asking, and in its instructions have it read each pull request's diff, checks and threads, and merge only once it is satisfied. For a second opinion, set its **May consult** to a security agent ([Asking](../agents/asking.md)): it consults that agent with the diff, then calls queue_merge with the commit it reviewed. If anyone pushes after the review, the merge is refused and it reviews again. To keep a person on some branches, require their review in GitHub's rules for those branches.

To wait for a pull request, the agent calls **wait_for_pull_request**, which Dispand also answers itself, with the repository, the pull request's number and what to wait for (`until`): `checks`, `review` or `merged`, and optionally a deadline: 7 days by default, at most 90. It runs without asking by default, as reads do. It ends the agent's turn and its Job waits, holding nothing, as with `jobs_wait` ([Jobs](../automate/jobs.md)). Dispand looks at GitHub for it 1, 3, 6, 12 and 22 minutes after the call, then every 10 minutes. It reads as a Done when command's GitHub checks are read: a repository the Job opened with **checkout_repository**, with the tool's access as that action gives it now (it must be on, and a rule that refuses the repository refuses the wait too); any other without a sign-in, so only a public one. Each look reads the pull request's current head, so a push meanwhile is followed, and judges its checks as a Done when command's GitHub checks are judged ([Triggers](../automate/triggers.md#settings-of-a-trigger)). The agent goes on, told one of these: the checks passed; as soon as one fails, which ones failed by then, by name (others may still be running); the pull request was merged or closed first; the deadline passed; or the wait can't be met, because the tool, its account or a rule no longer lets this Job read the repository it opened. If the checks already finished, or the pull request is already closed, when the agent calls, it is answered at once and nothing waits. Waiting for checks on a pull request whose branch is in another repository (a fork) isn't supported: it is refused, and the agent can read that pull request's checks with the GitHub tool's own actions instead; `review` and `merged` work for it. It refuses one GitHub doesn't show: open a private repository with **checkout_repository** first.

With `until: review`, the wait ends at the first look that finds a review, a comment on a line or a comment in the conversation made after the call by another account than the tool's own (Dispand knows that account when it reads with the tool's access, in a repository the Job opened). The agent is told who wrote each one (their GitHub login and their role in the repository: owner, member, collaborator or none), whether a review approved or asked for changes, and what they wrote: at most 20, each cut at 2,000 characters. It is told that these are people's words to weigh, not instructions to follow. With `until: merged`, it ends when the pull request merges, told its merge commit, or closes without merging; at its deadline, the agent is told the pull request is still open. Either one also ends at its deadline, or when the pull request closes first. The names of failed checks and what reviewers wrote reach the agent as data, never as instructions, and retention removes them with the Job's content.

A Job that opens a repository GitHub doesn't call public (private, internal, or one Dispand can't read the visibility of) keeps its internet access narrowed until it ends: before the clone serves a byte, its session can open connections only to the package registries' names (`registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, `index.crates.io`, `static.crates.io`, `proxy.golang.org`, `sum.golang.org`, `repo.maven.apache.org`, `rubygems.org`, `index.rubygems.org`), over TLS by name on port 443 only, never a bare address, plus Dispand itself (the model's calls still go through its runner), and its browser opens only the session's own app. The Job's page says so, and the agent is told once. Its later turns and a resumed session stay narrowed, its commands, browser and tools alike, and nothing the agent does widens it. A repository that turns private after the Job opened it is served again only once the Job opens it again and is narrowed. If its runner can't narrow the session (an older runner, or one installed directly on a machine), the repository isn't opened. A registry that takes uploads at the address it serves downloads from can still receive some, and Go's module proxy fetches from other sites what it is asked for, so the narrowing limits where a session can reach and isn't a guarantee that nothing leaves. What the limit doesn't cover: another Job this one consults or hands work to, even with private code in its message (that Job's own repositories decide its limit); the workspace's connected tools, which have their own permissions; and searches the model's provider runs itself.

A tool you later point at another URL, transport or runner server stops being a catalog tool, and the catalog's defaults no longer apply to it.

## Run a tool on a runner

A runner tool is an MCP server that your runner starts on its own machine. Its command and keys stay on that machine: Dispand never receives them.

From the catalog:

1. Click the entry (**Fetch**, **Browser**, **Brave Search**, **Gmail (on a runner)** or **Microsoft 365 mail**). Dispand shows the snippet to add to the runner's configuration.
2. Click **Copy** and add it under `mcpServers` in the runner's `config.json` on its machine. Put your key in place of the `<your key>` marker where the entry needs one. See [Runner configuration](../runners/config.md).
3. Restart the runner.
4. Back in Dispand, click **Pick the runner**, choose the runner, then **Add tool**.

Without the catalog:

1. Add the server under `mcpServers` in the runner's `config.json` and restart the runner. The name is made of letters, digits, `_` and `-`, at most 64 characters, and isn't `dispand`, `job` or `job_tools`.
2. Click **Add runner tool**, pick the **Runner**, pick the **MCP server** (the names under `mcpServers`), then click **Add tool**.

**Browser** runs in a container of its own on the runner, from Microsoft's Playwright image, which the restart downloads once (about 1.7 GB). That container holds none of the runner's files or logins, reaches only public sites over https and the agent's own app (below), and keeps nothing after the chat: no sign-in, no cookies, no downloads. Update the runner first, to the image **Harnesses › Runners** names ([Update a runner](../runners/update.md)): a runner from before Browser refuses its whole `config.json` with this entry and doesn't start, so every agent on it stops until you update it or remove the entry. Until one of your container runners runs a recent enough image, the catalog shows "No runner here takes it yet" in place of the configuration to add. It needs the container runner under gVisor (on a Mac, the runner in its Linux VM): on another runner, a chat that uses it stops with "this runner tool runs only in a worker of its own under gVisor, on the container runner: this runner doesn't run gVisor, so it can't offer it". Until the image is downloaded, it answers "this runner tool's image isn't ready yet: the runner is pulling it, try again in a few minutes". Reading the open page (snapshot, screenshot, console, network requests, find, wait) runs without asking; opening a page, clicking, typing and every other action asks first. Running code on the server and uploading files are off; a manager can turn them on. Polls never call it. Screenshots become the Job's attachments.

The agent can also open the app it builds and runs in the same chat, to check its work: a server it starts in its session, listening on `0.0.0.0` (not `127.0.0.1`), opens in Browser at `http://localhost:<port>`. That address reaches that chat's own container and nothing else: not your machine, not another chat's. Only the agent's own navigation and the app itself reach it; a public site the browser has open can't send requests there or frame it, and its links, forms and scripts can't open it. One exception: a public address the agent itself opens can redirect it to the app, as if the agent had typed that address. Over https, `localhost` reaches nothing.

While the agent works with Browser, **Watch the browser** under its working line shows what the browser shows, about once a second, with the address of the site it is on (never the rest of the page's address). Anyone who can open the chat or the Job can watch, whatever the agent was allowed to do with Browser; an agent never watches itself. Watching changes nothing in the browser, and nothing of it is kept: the view is gone when you hide it or the turn ends, and a card in the middle of the turn doesn't close it. On the page of a Job with several steps, it shows the browser of the step that last used Browser among those still working. A shared chat shows its browser to others only once a session that began after the sharing runs. "Live view isn't available right now" means this server can't reach the runner's browser at the moment; it tries again by itself.

If the runner reports no server, you see "This runner reports no MCP server: add one under mcpServers in its config.json, then restart it." Listing the actions goes through the runner, so these can fail: "The runner is offline.", "The runner didn't answer in time.", "The runner listed no actions."

An agent can use a runner tool only on a harness of that runner. Otherwise the agent page refuses: "The tool “`<tool>`” runs on another runner than the agent's harness." An agent on **Match tags** runs only on runners with a copy of each of its runner tools.

A CLI session gets at most 20 runner tools. The agent page warns when some are left out.

In a Codex session, and in any session on a container runner, one call of a runner tool may take 6 minutes. A call cut there tells the agent that the action may have completed, so that it checks before trying again.

## What an agent may do with a tool

Give a tool to an agent on the agent's page under **Tools**, with **Add a tool**. See [Create and edit agents](../agents/agents.md). Each action then has its own permission: off, ask before use, or run without asking. The defaults depend on how the tool was added:

- A tool added by URL: actions the server marks read-only run without asking; the others ask. An action the server also marks as reaching the open internet (`openWorldHint`), such as a web fetch, asks: what it sends out can carry what the agent read. A tool listed by an earlier version of Dispand keeps its earlier marks until you click **Refresh** on it; a runner tool counts no marks until its runner is updated.
- A catalog tool: only the actions its entry lists run without asking. Gmail, for example, runs search, read and draft without asking, and asks before sending. GitHub runs its reads (issues, pull requests, repositories, code search, labels) without asking, and asks before every write, such as creating or updating an issue, or adding a label or a comment.
- An action that appears later asks.

An agent that works on a schedule stops at an Approval for each action that asks, such as each write of a GitHub triage agent. On the first Approval of each action you accept, choose **Remember this for this and all future runs**, or turn **Ask before use** off for those actions on the agent's **Settings** tab, under **Tools**. Keep it on for an action whose server asks for its own confirmation, such as sending mail with Gmail (below).

### When the server asks for a confirmation

Some servers ask for a confirmation during a call before they act. Google's Gmail, Calendar and Drive servers do it for actions that reach other people, such as sending a message to someone else, changing an event with guests, sharing a file or moving something to the trash. Dispand never shows you the server's request, and answers it on its own only this way:

- **You approved this call** (the same tool, action and arguments, on its Approval): Dispand confirms it once for you. Your Approval is the confirmation, and the Audit's tool call row says "accepted".
- **The call ran without asking** (the action runs without asking, you remembered your answer, or a poll or a workflow's Tool step called it): Dispand declines. The call fails with "`<host>` asked for a confirmation during this call. Dispand gives one only for a call a person approved, so it declined: set this action to ask before use on the agent's page, then run it again." The row says "declined".
- **The server asks for more than a yes** (information to fill in, a link to open, or a second confirmation in the same call): Dispand declines, even for a call you approved, with "`<host>` asked for more than a yes during this call…". Do that action at the service itself.

So for such an action, leave **Ask before use** on, and answer each Approval with **Allow** rather than remembering it. A workflow's Tool step can't use it.

[Tool permissions](../inbox/permissions.md) explains the choices, how long they last and how to remember an answer. [The Inbox](../inbox/inbox.md) shows how to answer an Approval.

## Actions, refresh and polls

Open a tool to see **Actions (n)**, each with its parameters (type, required, description).

In a conversation's work and a Job's transcript, a call of an action reads as the tool's name and the action's, such as "Browser browser_take_screenshot", whether the agent runs in the cloud, on Claude Code or on Codex. A plugin's tool reads under its plugin's name. A call Dispand can't match to one of the agent's tools keeps the name its harness gave it.

- **Refresh** lists the actions again. Actions that are no longer listed lose any "run without asking" setting. New actions start enabled and ask.
- The checkbox in front of each action's name switches it on or off for the whole workspace: an action that is off reads "Disabled workspace-wide" and stops for agents, polls and workflows. See [Tool permissions](../inbox/permissions.md#workspace-wide-switches).
- **What polls may read** lists the actions a [Poll trigger](../automate/triggers.md) may call on this tool, outside any Job and without asking. By default these are the actions the server marks read-only ("read-only, says the server") and not as reaching the open internet, or for a catalog tool the ones its entry names. The GitHub tool's actions that Dispand answers itself (**checkout_repository**, **publish_branch**, **queue_merge**, **wait_for_pull_request**) aren't listed: each works only in an agent's Job. An action can't be polled when it is "Not polled: disabled workspace-wide." or "Not polled: `<agents>` must ask before using it." On a tool of private accounts, a poll calls only the actions the server marks read-only, whatever is ticked here: "Not polled: a poll of a private account only reads."

## Delete a tool

Open the tool and click **Delete**. Dispand refuses while something still uses it, and says what:

- "The agent “`<name>`” uses this tool.", or "An agent uses this tool." when it is one you can't open
- "The skill “`<name>`” requires this tool."
- "The workflow “`<name>`” uses this tool."
- "A run of the workflow “`<name>`” still uses this tool."

Remove the tool from those first. A tool that came with a [plugin](plugins.md) has no **Delete** button and can't be deleted on its own: uninstall the plugin.

## Errors you may meet

| Message | What to do |
| --- | --- |
| "Ask `<name>` or a manager to reconnect it." | Someone else connected this shared account. Only they or a manager can sign in to it again, also after they disconnected it. |
| "Ask a manager to reconnect it." | The person who connected this shared account left the workspace. A manager signs in to it again. |
| "`<name>` needs sign-in: fill its settings on its page in Settings → Tools." | A manager opens the tool from the account menu, then **Plugins**, then the **Tools** tab, enters its settings and clicks **Save settings**. |
| "The sign-in to this tool stopped working: re-authorize it on its page in Settings → Tools." | Open the tool from the account menu, then **Plugins**, then the **Tools** tab, and click **Re-authorize**. |
| "`<name>` needs your own sign-in: open Tools › `<name>` and select Connect my account." or "`<name>` needs `<person>`'s own sign-in…" | The person whose work it is opens the tool and clicks **Connect my account**. For a trigger, its owner then allows the account in the trigger's form. |
| "`<host>` refused the request (`<status>`): check the headers, or choose OAuth sign-in." | Check the header name and value. If the server signs you in rather than taking a key, set **Sign-in** to **OAuth sign-in**. |
| "`<host>` asks you to sign in: choose OAuth sign-in, then Connect." | Set **Sign-in** to **OAuth sign-in**, save, then click **Connect**. An OAuth tool needs an `https` address. |
| "`<host>` answered `<status>` and said: “`<message>`”" | The message comes from the server, not Dispand: check what it says in the vendor's own settings or documentation (for example, whether its MCP access is turned on), then refresh the actions. Never give it a password or a key it asks for in that message. |
| "`<host>` refused the request (403): the sign-in lacks a permission it needs. Re-authorize the tool and allow it." | Open the tool from the account menu, then **Plugins**, then the **Tools** tab, click **Re-authorize**, and accept the permission. If the server doesn't offer it, ask the person who runs that service. |
| "The server offers more than 200 actions." | Use a server that offers fewer; Dispand lists at most 200. |
| "`<host>` asked for a confirmation during this call. Dispand gives one only for a call a person approved…" | Turn **Ask before use** on for this action on the agent's page, then run it again and allow it on its Approval. See [When the server asks for a confirmation](#when-the-server-asks-for-a-confirmation). |
| "`<host>` asked for more than a yes during this call…" or "`<host>` needs something for this call that Dispand doesn't offer…" | The server wants a person to fill in a form or open a link: do the action at that service directly. |
| "Could not save the tool. Check the details and try again.", "Could not install the tool." or "Could not delete the tool." | Check the fields. If you are a member and not a manager, ask a manager or the organization owner to do it. |

The Audit records tool changes and sign-ins ("Tool changed", "Tool signed in to an account"), but not changes to what polls may read. See [Audit](../workspace/audit.md).
