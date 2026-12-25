# Slack

The **Slack** catalog entry reaches Slack's hosted MCP server (`https://mcp.slack.com/mcp`,
[Slack's docs](https://docs.slack.dev/ai/slack-mcp-server)). Slack registers no client for it:
each workspace signs in with a Slack app of its own, created internal to its Slack workspace. Slack
lets only internal apps and Marketplace apps use its server, so Dispand can't provide one Slack
client for every install without a Marketplace listing, and doesn't.

1. At [api.slack.com/apps](https://api.slack.com/apps), create an app in your Slack workspace.
2. Under **OAuth & Permissions**, add Dispand's callback (`https://<your Dispand host>/oauth/callback`)
   as a redirect URL, and these **user token** scopes: `search:read.public`, `search:read.private`,
   `search:read.mpim`, `search:read.im`, `search:read.files`, `search:read.users`,
   `channels:history`, `groups:history`, `mpim:history`, `im:history`, `channels:read`,
   `groups:read`, `im:read`, `mpim:read`, `users:read`, `chat:write` and `files:write`. A workspace
   that requires app approval needs an admin to approve it.
3. Under **Agents**, switch on **Enable Slack MCP Server**. Without it, the sign-in works but Slack
   refuses every call.
4. Copy the app's client ID and client secret from **Basic Information**.
5. In Dispand, install **Slack** from the catalog, open the tool, click **Enter a client id**, enter
   them, then **Connect**.

The tool acts as the person who signed in. Slack publishes no read-only marks for its actions, so
every action asks unless a person sets it to run without asking.
