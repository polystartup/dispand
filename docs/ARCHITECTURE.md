# Architecture of dispand

How Dispand is built, in parts:

- [Diagrams](architecture/diagrams.md): Context, Containers, States, A runner's connection.
- [Packages, the API, runners and harnesses](architecture/runners-and-harnesses.md): Apps and packages, API, Runners, Native skill selection (protocol 16), Each CLI's usage, and holds (protocol 42, `apps/runner/src/usage.ts`), Harnesses, Cloud sessions.
- [Workflows, the engine and Jobs](architecture/engine.md): Workflows and the engine, Schedules, Jobs and triggers, Checkpoints, Harness slots, Why no durable-execution library.
- [Telemetry and Audit](architecture/telemetry-and-audit.md): Telemetry, Audit.
- [Retention](architecture/retention.md): Periods, Content and records, Runs, Row changes and polled items, Run records.
- [Platform tools, Stem, memory and the Inbox](architecture/assistant-and-inbox.md): Platform tools, Stem, The enhancement review, The platform skill, Skills and tools in sessions, Memory, Skills in cloud sessions, What polls may read, Proposals, Inbox, Push notifications, Stopping a run, Pages and widgets.
- [The runner](architecture/runner.md): The runner, Usage reports and holds (protocol 42), Acknowledged delivery (protocol 43), A start's files (protocol 44), Reasoning effort (protocol 45), Steered starts (protocol 46), A fetch names its session (protocol 47), A plugin's stdio server on a runner (runner side), A plugin's stdio server on a runner (server side), Runner distribution.
- [Data, attachments and chat messages](architecture/data.md): Data, Tables (Data), Rows (Data), Data screens, Attachments (Data), Chat attachments, Steering (protocol 33), One row per assistant message (protocol 41), Streamed text as parts, Secrets at rest.
- [The workspace archive](architecture/workspace-archive.md): Layout, Records, The setup, The history, and each person's own things, What is bound to the install, Writing, Reading, The encrypted container, The export, The format's version, Where each table goes, What it never holds.
- [Tools, skills and plugins](architecture/tools-skills-plugins.md): Tools (MCP servers), Skills, Plugins, Skill sources.
- [Authentication, gates, the server and deployment](architecture/auth-and-deployment.md): Authentication and authorization, Organization gate, Workspace hold, Automations hold, Place gate, Web server settings, Class names, Build and migrations, Package, Design, Production entry, App startup, Health, Upgrades, Deployment, Decisions.
- [Tool permissions and plugin updates](architecture/permissions-and-plugin-updates.md)
- [Chats, the slash picker and languages](architecture/chats-and-languages.md): Continuing an ended chat, Queued chat messages, Assistant slash picker, English and French.
- [Linting](architecture/linting.md): What runs, Why Oxlint, Where Oxlint differs from ESLint, Risks, Revisit.

What must never happen, and what keeps it so, per trust boundary: [the security model](security/README.md).
