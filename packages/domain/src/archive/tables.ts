import type { Kind } from "./format.ts";

// Where each table of the database goes, so that none is left out of an archive without a word. A test reads
// every table the schema declares and fails for one that isn't here; the document lists them alike.

export type Place =
  /**
   * In the archive: its data (`format`), its `setup`, what happened and each person's own things (`history`), or what is bound to
   * the install's people and address (`install`). `as`: the kinds of the records, or the manifest.
   */
  | { to: "format" | "setup" | "history" | "install"; as: Kind[] | "manifest"; which?: string }
  /** Never leaves the install. */
  | { to: "stays"; because: string };

const data = (...as: Kind[]): Place[] => [{ to: "format", as }];
const setup = (...as: Kind[]): Place[] => [{ to: "setup", as }];
const history = (...as: Kind[]): Place[] => [{ to: "history", as }];
const install = (...as: Kind[]): Place[] => [{ to: "install", as }];
const stays = (because: string): Place[] => [{ to: "stays", because }];

const SIGNED = "Signed per install: everyone signs in again";
const BRIEF = "It lasts minutes, and dies with its request or process";

/** Where each table goes, by its name. One whose rows go to two places is in both, each with what it takes (`which`). */
export const TABLES: Record<string, Place[]> = {
  tables: [
    { to: "format", as: ["tables"], which: "Each" },
    { to: "setup", as: ["pluginTables"], which: "What a plugin's keeps of it: its name there, and the definition it was last merged with" },
  ],
  fields: [
    { to: "format", as: ["fields"], which: "Each" },
    { to: "setup", as: ["pluginTables"], which: "The plugin's name of each it made" },
  ],
  rows: data("rows"),
  attachments: data("files"),
  // Its text is read again from its file where the file goes, as the product reads any file it has no text of.
  attachment_texts: stays("Rebuilt from its file by the install that gets it"),

  user: setup("people"),
  workspaces: [{ to: "setup", as: "manifest" }],
  workspace_members: setup("people"),
  workspace_invitations: setup("invitations"),
  teams: setup("teams"),
  team_members: setup("teams"),
  team_permissions: setup("teams"),
  // An item's list names it by its kind and id: one not in the copy is gone, and names nothing once loaded.
  access_grants: setup("grants"),
  workspace_settings: setup("settings"),
  harnesses: setup("harnesses", "secrets"),
  marketplaces: setup("marketplaces"),
  tools: setup("tools", "secrets"),
  plugins: setup("plugins"),
  plugin_files: setup("plugins"),
  plugin_native_files: setup("plugins"),
  skill_packages: setup("skills"),
  skill_package_tools: setup("skills"),
  skills: setup("skills"),
  skill_files: setup("skills"),
  skill_file_upstream: setup("skills"),
  agents: setup("agents"),
  agent_skills: setup("agents"),
  agent_tools: setup("agents"),
  agent_tables: setup("agents"),
  agent_consults: setup("agents"),
  agent_escalations: setup("agents"),
  agent_native_plugins: setup("agents"),
  agent_tool_decisions: setup("decisions"),
  triggers: setup("triggers", "secrets"),
  schedules: setup("workflows"),
  poll_items: setup("items"),
  // What a webhook sent while the workspace was held, as the items they become once it isn't: their Jobs start where it goes on.
  held_deliveries: setup("items"),
  // A row its Job did stays done where the workspace goes on: taken again, it would be done and paid for twice.
  take_rows: setup("takes"),
  take_decisions: stays("Rewritten by the next pick: why a list waits is read of the install it waits on"),
  events: [
    { to: "setup", as: ["changes"], which: "A row's change, not yet matched with the triggers or still waiting for a Job" },
    { to: "history", as: ["events"], which: "Every other: those already processed, and a question's or a Job's" },
  ],
  // A deleted one stays for its runs, archived and without its schedule: in the setup, it would run again.
  workflows: [
    { to: "setup", as: ["workflows"], which: "Those not deleted (`archivedAt`)" },
    { to: "history", as: ["deletedWorkflows"], which: "The deleted ones" },
  ],
  workflow_versions: [
    { to: "setup", as: ["workflows"], which: "The current version of each workflow not deleted" },
    { to: "history", as: ["versions"], which: "The earlier versions, and those of a deleted workflow" },
  ],
  pages: [
    { to: "setup", as: ["pages"], which: "The workspace's, which have no owner" },
    { to: "history", as: ["ownPages"], which: "A person's own" },
  ],
  page_versions: setup("pages"),
  // Its `yes` and `no` are page calls whose inputs name rows and fields: its Approvals stay with it, counted in the manifest.
  page_requests: stays("An open request is its page's to make again on the new install"),
  // A person's stop answers the requests a page makes here, which stay: on the new install the page asks afresh, and they stop it again.
  page_request_stops: stays("A stop is of the requests that stay; the page's new ones are the person's to stop again"),
  job_narrowings: stays("A running Job that holds private code, for its sessions' network: nothing runs while a workspace moves, and a Job's ended"),
  job_repositories: stays("What a running Job opened for its Git gateway: nothing runs while a workspace moves, and a Job's ended"),
  // shortcut: a Job's helpers stay behind when its workspace moves; carry them in its history once anyone asks.
  job_helpers: stays("A Job's helpers, for its page: their cost is in its spending, which goes, and their Audit rows go too"),
  staged_pushes: stays("A running Job's push waiting for publish_branch: nothing runs while a workspace moves, and a Job's ended"),
  published_branches: stays("Which branches Dispand published with a tool: on the new install, an agent publishes a branch of its own again"),
  memories: [
    { to: "setup", as: ["memories"], which: "Shared: the workspace's, a table's or an agent's" },
    { to: "history", as: ["privateMemories"], which: "A person's private memory" },
  ],
  // A deleted trigger's budget holds the Jobs it started until its period ends.
  spending_limits: [
    { to: "setup", as: ["budgets"], which: "Those of the workspace, an agent or a trigger that is there" },
    { to: "history", as: ["endedBudgets"], which: "A deleted trigger's (`endsAt`)" },
  ],
  model_prices: setup("prices"),
  // The hash of its token among the secrets. What its CLIs and servers are, it says again as it connects.
  runners: setup("runners", "secrets"),

  // On a person's own page only: the product refuses them on a workspace's.
  widgets: history("widgets"),
  page_pins: history("pins"),
  memory_revisions: history("revisions"),
  runs: history("jobs"),
  cases: history("cases"),
  step_runs: history("steps"),
  messages: history("messages"),
  // The text still streaming into a message is the end of its text.
  message_parts: history("messages"),
  artifacts: history("artifacts"),
  artifact_consents: history("artifacts"),
  conversation_reads: history("reads"),
  // An item gone since still restricts who may read the run.
  run_limits: history("limits"),
  chat_queue: history("queued"),
  cloud_sessions: history("sessions", "transcript"),
  questions: history("questions"),
  proposals: history("proposals"),
  setup_steps: history("setupSteps"),
  plugin_conflicts: history("conflicts"),
  plugin_readings: history("releaseNotes"),
  roots: history("roots"),
  trigger_fires: history("fires"),
  schedule_fires: history("fires"),
  event_fires: history("eventFires"),
  polls: history("polls"),
  audit: history("audit"),
  spending: history("spending"),
  spending_calls: history("calls"),
  tool_effects: history("toolEffects"),
  notes: history("notes"),
  // What an import keeps for someone who hasn't accepted their invitation yet: each as the kind it was, some of the setup and of the install too.
  held_records: history("jobs", "privateMemories", "ownPages"),

  account: install("accounts"),
  // With the password's account: its secret and codes opened, sealed again by the install that loads it.
  two_factor: install("accounts"),
  organizations: install("organizations"),
  organization_members: install("people"),
  subscription_enrollments: install("enrollments"),
  subscription_limits: install("enrollments"),
  subscription_plan_caps: install("planCaps"),
  personal_grants: install("personalGrants"),
  oauth_client: install("clients"),
  oauth_resource: install("resources"),
  oauth_client_resource: install("clientResources"),
  // A table's name, not a token.
  // nosemgrep
  oauth_refresh_token: install("refreshTokens"),
  // A table's name, not a token.
  // nosemgrep
  oauth_access_token: install("accessTokens"),
  oauth_consent: install("consents"),
  oauth_client_assertion: stays(`${BRIEF}: an app's proof of itself, used once`),
  connector_grants: install("connections"),
  push_keys: install("pushKeys"),
  push_subscriptions: install("pushSubscriptions"),
  push_deliveries: install("pushDeliveries"),
  push_failure_deliveries: install("pushDeliveries"),
  note_push_deliveries: install("pushDeliveries"),
  notification_settings: install("notificationSettings"),
  morning_summaries: install("summaries"),
  email_sends: install("emailSends"),
  email_deliveries: install("emailDeliveries"),
  email_failure_deliveries: install("emailDeliveries"),

  directory_skills: stays("A cache, read again by the next search: the community mark travels on each plugin and skill"),
  session: stays(SIGNED),
  verification: stays(SIGNED),
  // Its address changes with the move, and a token in a file would let whoever has it read the workspace: its person makes it again.
  access_tokens: stays("Bound to the old address, and a risk in a file: each is named to make again"),
  // Sealed for this install and its person, and a key to their own account elsewhere: no file holds one, nor a yes to it without it.
  tool_sign_ins: stays("A person's own account on a tool, sealed for them: each connects theirs again"),
  tool_sign_in_agents: stays("Which agents a person let use their own account: asked again once they connect it"),
  runner_pair_requests: stays(BRIEF),
  subscription_challenges: stays(BRIEF),
  spending_reservations: stays(BRIEF),
  import_parts: stays("An uploaded archive, which waits a day at most to be loaded"),
  // What it waits for is checked against this install's Jobs and clock: its step carries that it waited (`pendingAction.wait`).
  waits: stays("A Job's wait: an open one ends where the workspace lands, its agent told it can't be met there"),
};
