import type { Kind } from "./format.ts";

// Where each table of the database goes, so that none is left out of an archive without a word. A test reads
// every table the schema declares and fails for one that isn't here; the document lists them alike.

export type Place =
  /** In the archive: its data (`format`), its `setup`, or what happened and each person's own things (`history`). `as`: the kinds of the records, or the manifest. */
  | { to: "format" | "setup" | "history"; as: Kind[] | "manifest"; which?: string }
  /** Goes with its runner or its person: not in the archive yet. */
  | { to: "runner" }
  /** Never leaves the install. */
  | { to: "stays"; because: string };

const RUNNER: Place[] = [{ to: "runner" }];
const data = (...as: Kind[]): Place[] => [{ to: "format", as }];
const setup = (...as: Kind[]): Place[] => [{ to: "setup", as }];
const history = (...as: Kind[]): Place[] => [{ to: "history", as }];
const stays = (because: string): Place[] => [{ to: "stays", because }];

const INSTALL = "It belongs to the install";
const SIGNED = "Signed per install; passwords never leave it";
const APPS = "Connected AI apps connect again: tokens are bound to the old address and stored as hashes";
const PUSH = "Bound to the old install's notification key";
const BRIEF = "It lasts minutes, and dies with its request or process";
const LATER = "Not in an archive yet: a moved workspace has none until a later piece carries them";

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
  // Its name only.
  runners: setup("runners"),

  // On a person's own page only: the product refuses them on a workspace's.
  widgets: history("widgets"),
  page_pins: history("pins"),
  memory_revisions: history("revisions"),
  runs: history("jobs"),
  step_runs: history("steps"),
  messages: history("messages"),
  // The text still streaming into a message is the end of its text.
  message_parts: history("messages"),
  artifacts: history("artifacts"),
  artifact_consents: history("artifacts"),
  conversation_reads: history("reads"),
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

  notes: history("notes"),

  notification_settings: RUNNER,
  email_sends: RUNNER,
  email_deliveries: RUNNER,
  email_failure_deliveries: RUNNER,
  subscription_enrollments: RUNNER,
  subscription_limits: RUNNER,
  subscription_plan_caps: RUNNER,
  personal_grants: RUNNER,

  directory_skills: stays("A cache, read again by the next search: the community mark travels on each plugin and skill"),
  organizations: stays(INSTALL),
  organization_members: stays(INSTALL),
  session: stays(SIGNED),
  account: stays(SIGNED),
  two_factor: stays(SIGNED),
  verification: stays(SIGNED),
  oauth_client: stays(APPS),
  oauth_resource: stays(APPS),
  oauth_client_resource: stays(APPS),
  // A table's name, not a token.
  // nosemgrep
  oauth_refresh_token: stays(APPS),
  // A table's name, not a token.
  // nosemgrep
  oauth_access_token: stays(APPS),
  oauth_consent: stays(APPS),
  oauth_client_assertion: stays(APPS),
  connector_grants: stays(APPS),
  push_keys: stays(PUSH),
  push_subscriptions: stays(PUSH),
  push_deliveries: stays(PUSH),
  push_failure_deliveries: stays(PUSH),
  note_push_deliveries: stays(PUSH),
  teams: stays(LATER),
  team_members: stays(LATER),
  cases: stays(LATER),
  morning_summaries: stays("When each person's morning summary last went: the next one starts over"),
  // Its address changes with the move, and a token in a file would let whoever has it read the workspace: its person makes it again.
  access_tokens: stays("Bound to the old address, and a risk in a file: each is named to make again"),
  // Sealed for this install and its person, and a key to their own account elsewhere: no file holds one, nor a yes to it without it.
  tool_sign_ins: stays("A person's own account on a tool, sealed for them: each connects theirs again"),
  tool_sign_in_agents: stays("Which agents a person let use their own account: asked again once they connect it"),
  runner_pair_requests: stays(BRIEF),
  subscription_challenges: stays(BRIEF),
  spending_reservations: stays(BRIEF),
};
