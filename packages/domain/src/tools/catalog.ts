import type { PollContinuation } from "../triggers/model.ts";
import { refusedListing } from "./errors.ts";
import type { ToolAction, ToolConnector, ToolTransport } from "./mcp.ts";
import { MAIL_SCHEME } from "./mail/address.ts";
import { servedActions } from "../git/actions.ts";
import { GITHUB_FILE_WRITES } from "../git/floors.ts";
import { GMAIL_URL, GRAPH_URL, type OAuthRequest } from "./oauth-provider.ts";
import type { PROVIDED_CLIENTS } from "./provided.ts";

/** A setting the owner fills in when installing an HTTP entry (`{key}` in its header templates). */
export type CatalogSetting = { key: string; label: string; help: string };

/**
 * A poll trigger's settings that read the entry's new items, filled in when the
 * owner picks the tool for a poll: the action, its arguments (`{{lastPoll}}` or
 * `{{lastPollEpoch}}` for "newer than"), where the items and their ids are, and the continuation
 * when the action pages.
 */
export type PollPreset = {
  action: string;
  arguments: Record<string, unknown>;
  itemsPath: string;
  idPath: string;
  continuation?: PollContinuation;
};

/** The kinds the catalog's list groups its entries by, in the list's order. */
export const CATALOG_GROUPS = ["mail", "chat", "files", "projects", "customers", "code", "web", "automation"] as const;
export type CatalogGroup = (typeof CATALOG_GROUPS)[number];

/**
 * What every entry may add to a tool. `group`: where the catalog's list shows it. `unasked`: the actions that run without asking when a
 * person gives the tool to an agent; every other action asks, whatever the server
 * says of it. `disabled`: actions initially unavailable workspace-wide. `pollable`: the actions a poll may read, in place of the
 * read-only ones. `poll`: its poll preset, a trigger's config as it is. `creates`: the actions whose result is one new item
 * of that poll (its id at the preset's `idPath`), such as Drive's create_file: one called by a Job the trigger started is
 * recorded as the trigger's own, so it never starts another Job (`recordOwnItems`). `docs`: the set-up steps, a file of
 * Dispand's repository.
 */
type Shared = {
  id: string;
  group: CatalogGroup;
  name: string;
  description: string;
  unasked?: string[];
  disabled?: string[];
  pollable?: string[];
  poll?: PollPreset;
  creates?: string[];
  docs?: string;
};

/**
 * An action an HTTP entry's server offers, as its documentation describes it: whether it only
 * reads, whether a poll may read it, and whether an agent given the tool asks before using it
 * (`ask`, the default for an action that doesn't only read), or is initially disabled workspace-wide. The tool starts with these, so its
 * flags and poll triggers can be set before its owner signs in; the first listing that succeeds
 * replaces them, as any listing does.
 */
export type CatalogAction = { name: string; description: string; readOnly?: true; pollable?: true; ask?: boolean; disabled?: true };

/**
 * Whose OAuth client an entry's sign-in uses. `registers`: Dispand's own, which the vendor's
 * authorization server registers or reads from its metadata document, so there is nothing to
 * enter. `own`: one the owner registers with the vendor and enters on the tool's page. A
 * `ProvidedClass`: the client of that vendor the install provides (`ProvidedClient`), or else the
 * owner's own.
 */
export type CatalogClient = "registers" | "own" | ProvidedClass;
export type ProvidedClass = keyof typeof PROVIDED_CLIENTS;

/**
 * A tool Dispand knows how to set up. `http` entries become HTTP tools, their headers filled
 * from the settings (and sealed), or signing in with OAuth (`oauth`: the scopes the sign-in asks
 * for, the authorization request's extra parameters, and whose client it uses), connected afterwards on the tool's
 * page. `runner` entries run on the owner's machine: Dispand only shows the snippet to add to the
 * runner's config, and their keys and sign-ins never leave that machine.
 */
export type CatalogEntry =
  | (Shared & {
      kind: "http";
      url: string;
      transport: ToolTransport;
      headers: { name: string; template: string }[];
      settings: CatalogSetting[];
      oauth?: OAuthRequest & { client: CatalogClient };
      /** Dispand serves it itself (an in-process server): its actions are Dispand's own code, so its address needs no `https:` and its reads no `evidence`. */
      inProcess?: true;
      actions: CatalogAction[];
      /** Where its actions' names and read-only marks come from: the vendor's documentation (an https address) or its server's listing. Required once it declares a read. */
      evidence?: string;
    })
  | (Shared & {
      kind: "runner";
      /** `sandbox.image`: the runner runs it in a worker of its own from that image, pinned by digest (container runner under gVisor only). */
      server: { command: string; args: string[]; env: string[]; sandbox?: { image: string } };
    });

/** The Browser's actions that only read the open page: they run without asking. */
const BROWSER_READS = [
  "browser_snapshot",
  "browser_take_screenshot",
  "browser_console_messages",
  "browser_network_requests",
  "browser_network_request",
  "browser_find",
  "browser_wait_for",
];

const GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"];

const GOOGLE = "https://www.googleapis.com/auth/";
/** The scopes each Google server's setup page gives, and offline access, so Google gives a refresh token (on consent). */
const GOOGLE_OFFLINE = { access_type: "offline", prompt: "consent" };
const GOOGLE_CALENDAR_SCOPES = ["calendar.calendarlist.readonly", "calendar.events.freebusy", "calendar.events.readonly", "calendar.events"].map(
  (s) => GOOGLE + s,
);
const GOOGLE_DRIVE_SCOPES = [`${GOOGLE}drive.readonly`, `${GOOGLE}drive.file`];
/** Where an entry's names and read-only marks come from when its server lists its actions without a sign-in (Google's, Context7). */
export const OPEN_LISTING = "tools/list at the server's address, without a token";
/** Names and read-only marks seen in the server's listing once signed in (2026-12-23): a reviewer with an account can list them again. */
export const SIGNED_IN_LISTING = "tools/list at the server's address, signed in";

/** Microsoft 365's mail actions: the server is started with these alone, so its sign-in asks for mail permissions only. */
const MICROSOFT_MAIL_TOOLS = [
  "list-mail-folder-messages",
  "list-mail-messages",
  "get-mail-message",
  "read-mail-text",
  "list-mail-attachments",
  "get-mail-attachment-content",
  "create-reply-draft",
];

type HttpEntry = Extract<CatalogEntry, { kind: "http" }>;

/** Whether a declared action runs without asking when a person gives the tool to an agent. */
const unaskedByDefault = (a: CatalogAction) => !(a.ask ?? !a.readOnly);

/**
 * An HTTP entry whose `unasked` and `pollable` come from its actions, so they can't disagree.
 * `pollable`: the ones marked, or, when none is, the ones the server calls read-only (the tool's
 * default). `unasked`: the declared ones that run unasked; an action the entry doesn't declare
 * asks (`defaultUnasked`).
 */
const http = (entry: Omit<HttpEntry, "kind" | "unasked" | "pollable">): HttpEntry => {
  const pollable = entry.actions.flatMap((a) => (a.pollable ? [a.name] : []));
  // With the reads Dispand serves on it itself (`git/actions.ts`): `checkout_repository` runs unasked, as the server's reads do.
  const served = servedActions(entry.id).flatMap((a) => (a.readOnly ? [a.name] : []));
  const unasked = [...entry.actions.flatMap((a) => (unaskedByDefault(a) ? [a.name] : [])), ...served];
  return { ...entry, kind: "http", unasked, ...(pollable.length ? { pollable } : {}) };
};

const read = (name: string, description: string, more: Partial<CatalogAction> = {}): CatalogAction => ({ name, description, readOnly: true, ...more });
const write = (name: string, description: string, more: Partial<CatalogAction> = {}): CatalogAction => ({ name, description, ...more });

export const CATALOG: readonly CatalogEntry[] = [
  http({
    id: "github",
    group: "code",
    name: "GitHub",
    description: "Repositories, issues, pull requests and code search, as the account of the token.",
    url: "https://api.githubcopilot.com/mcp/",
    transport: "streamable-http",
    // Its default toolsets plus labels, so an agent can list a repository's labels (X-MCP-Toolsets, its remote-server docs).
    headers: [
      { name: "authorization", template: "Bearer {token}" },
      { name: "x-mcp-toolsets", template: "default,labels" },
    ],
    settings: [
      {
        key: "token",
        label: "Personal access token",
        help: "A GitHub personal access token; the tool acts as its account, with its permissions.",
      },
    ],
    evidence: "https://github.com/github/github-mcp-server/blob/main/README.md",
    // Its direct file writes and its merge start disabled; the merge, and an approving review, are refused whatever is set (`git/floors.ts`).
    disabled: [...GITHUB_FILE_WRITES, "merge_pull_request"],
    // The reads of its README's default toolsets (context, repos, issues, pull_requests, users) and
    // of labels, all marked read-only there and in its live listing; its other actions ask.
    actions: [
      read("get_me", "Get my user profile"),
      read("get_teams", "Get teams"),
      read("get_team_members", "Get team members"),
      read("search_repositories", "Search repositories"),
      read("get_file_contents", "Get file or directory contents"),
      read("search_code", "Search code"),
      read("search_commits", "Search commits"),
      read("list_branches", "List branches"),
      read("list_commits", "List commits"),
      read("get_commit", "Get commit details"),
      read("list_tags", "List tags"),
      read("get_tag", "Get tag details"),
      read("list_releases", "List releases"),
      read("get_latest_release", "Get latest release"),
      read("get_release_by_tag", "Get a release by tag name"),
      read("list_repository_collaborators", "List repository collaborators"),
      read("list_issues", "List issues"),
      read("search_issues", "Search issues"),
      read("issue_read", "Get issue details"),
      read("get_label", "Get a specific label from a repository"),
      read("list_label", "List labels from a repository"),
      write("label_write", "Create, update or delete a label"),
      read("list_issue_types", "List available issue types"),
      read("list_issue_fields", "List issue fields"),
      read("list_pull_requests", "List pull requests"),
      read("search_pull_requests", "Search pull requests"),
      read("pull_request_read", "Get details for a single pull request"),
      read("search_users", "Search users"),
      write("issue_write", "Create or update issue/pull request"),
    ],
  }),
  http({
    id: "firecrawl",
    group: "web",
    name: "Firecrawl",
    description: "Scrape, crawl, map and search the web, with clean Markdown results.",
    url: "https://mcp.firecrawl.dev/v2/mcp",
    transport: "streamable-http",
    headers: [{ name: "authorization", template: "Bearer {apiKey}" }],
    settings: [{ key: "apiKey", label: "API key", help: "Your Firecrawl API key (fc-…), from firecrawl.dev." }],
    evidence: "https://docs.firecrawl.dev/mcp-server",
    // Each call spends the account's credits, and what it fetches can carry what the Job read.
    actions: [
      write("firecrawl_scrape", "Scrape one page's content, as Markdown"),
      write("firecrawl_map", "List the URLs of a site"),
      write("firecrawl_search", "Search the web, with optional content of the results"),
      write("firecrawl_crawl", "Crawl the pages under a site"),
      read("firecrawl_check_crawl_status", "Check the status of a crawl"),
    ],
  }),
  http({
    id: "tavily",
    group: "web",
    name: "Tavily",
    description:
      "Search the web, and extract, crawl and map sites, for AI agents. Signs in to your Tavily account, with no client to enter; each call spends its credits and asks.",
    url: "https://mcp.tavily.com/mcp/",
    transport: "streamable-http",
    headers: [],
    settings: [],
    // Tavily's authorization server registers Dispand; it has no narrower scope than these.
    oauth: { scopes: ["openid", "offline_access"], params: {}, client: "registers" },
    evidence: "https://docs.tavily.com/documentation/mcp",
    // Names from its docs. Each call spends credits and can carry what the Job read: every action asks.
    actions: [
      write("tavily_search", "Search the web"),
      write("tavily_extract", "Extract the content of pages"),
      write("tavily_crawl", "Crawl a site"),
      write("tavily_map", "Map a site's pages"),
      write("tavily_research", "Research a question across the web"),
    ],
  }),
  http({
    id: "exa",
    group: "web",
    name: "Exa",
    description: "Search the web and fetch pages, with Exa's search engine, free at a limited rate and with no sign-in. Each call asks.",
    // Keyless at a free rate limit, from an IPv4 address that reaches Exa directly.
    url: "https://mcp.exa.ai/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    evidence: "https://docs.exa.ai/reference/exa-mcp",
    // Names from its keyless listing. What it fetches can carry what the Job read: every action asks, whatever the server marks read-only.
    actions: [write("web_search_exa", "Search the web"), write("web_fetch_exa", "Fetch the content of pages")],
  }),
  http({
    id: "google-calendar",
    group: "mail",
    name: "Google Calendar",
    description:
      "List, search and read events and calendars, suggest meeting times, and create, update and answer events, through Google's hosted Calendar server. Signs in with the Google client your install provides, if any, or with your own Google Cloud OAuth client.",
    url: "https://calendarmcp.googleapis.com/mcp/v1",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: GOOGLE_CALENDAR_SCOPES, params: GOOGLE_OFFLINE, client: "google" },
    evidence: OPEN_LISTING,
    // No poll: its listing reads events by their time, never "created since".
    actions: [
      read("list_events", "Lists calendar events in a given calendar"),
      read("get_event", "Returns a single event on the specified calendar"),
      read("list_calendars", "Returns the calendars this user owns or has subscribed to"),
      read("suggest_time", "Suggests time periods across one or more calendars"),
      read("search_events", "Searches for events on the user's primary calendar"),
      write("create_event", "Creates a calendar event"),
      write("update_event", "Updates a calendar event"),
      write("delete_event", "Deletes a calendar event"),
      write("respond_to_event", "Responds to an event"),
    ],
    docs: "docs/services/google-workspace.md",
  }),
  http({
    id: "google-drive",
    group: "files",
    name: "Google Drive",
    description:
      "Search, read and download files, and create, copy, update, share and trash them, through Google's hosted Drive server. Signs in with the Google client your install provides, if any, or with your own Google Cloud OAuth client.",
    url: "https://drivemcp.googleapis.com/mcp/v1",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: GOOGLE_DRIVE_SCOPES, params: GOOGLE_OFFLINE, client: "google" },
    evidence: OPEN_LISTING,
    actions: [
      read("search_files", "Search files", { pollable: true }),
      read("list_recent_files", "List recent files"),
      read("read_file_content", "Read file content"),
      read("download_file_content", "Download file content"),
      read("get_file_metadata", "Get file metadata"),
      read("get_file_permissions", "Get file permissions"),
      read("list_file_revisions", "List file revisions"),
      read("list_shared_drives", "List shared drives"),
      read("get_shared_drive_metadata", "Get shared drive metadata"),
      write("create_file", "Create file"),
      write("copy_file", "Copy file"),
      write("update_file", "Update file"),
      write("upload_file_revision", "Upload file revision"),
      write("trash_file", "Trash file"),
      write("share_file", "Share file"),
      write("request_access", "Request access"),
      write("add_comment_reply", "Add comment reply"),
      write("resolve_comment_thread", "Resolve comment thread"),
    ],
    // A file created since the last poll is an item; one shared with you later, with an older creation time, is not.
    poll: {
      action: "search_files",
      arguments: { query: "createdTime > '{{lastPoll}}'", pageSize: 50, excludeContentSnippets: true },
      itemsPath: "files",
      idPath: "id",
      continuation: { path: "nextPageToken", argument: "pageToken" },
    },
    // Both return the new file: a Job that writes its result to Drive doesn't start itself again.
    creates: ["create_file", "copy_file"],
    docs: "docs/services/google-workspace.md",
  }),
  http({
    id: "google-docs",
    group: "files",
    name: "Google Docs",
    description:
      "Read and update documents, through Google's hosted Docs server. Signs in with the Google client your install provides, if any, or with your own Google Cloud OAuth client.",
    url: "https://docsmcp.googleapis.com/mcp/v1",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: [...GOOGLE_DRIVE_SCOPES, `${GOOGLE}documents.readonly`, `${GOOGLE}documents`], params: GOOGLE_OFFLINE, client: "google" },
    evidence: OPEN_LISTING,
    actions: [read("read_doc", "Reads a document"), write("update_doc", "Update document content")],
    docs: "docs/services/google-workspace.md",
  }),
  http({
    id: "google-sheets",
    group: "files",
    name: "Google Sheets",
    description:
      "Read spreadsheets and their values, and update, append, clear and insert, through Google's hosted Sheets server. Signs in with the Google client your install provides, if any, or with your own Google Cloud OAuth client.",
    url: "https://sheetsmcp.googleapis.com/mcp/v1",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: [...GOOGLE_DRIVE_SCOPES, `${GOOGLE}spreadsheets.readonly`, `${GOOGLE}spreadsheets`], params: GOOGLE_OFFLINE, client: "google" },
    evidence: OPEN_LISTING,
    actions: [
      read("get_spreadsheet", "Retrieves spreadsheet metadata and structure"),
      read("get_values", "Returns a range of values from a spreadsheet"),
      write("update_values", "Update values in a range"),
      write("update_formulas", "Update formulas in a range"),
      write("append_values", "Append values to a spreadsheet"),
      write("insert_dimension", "Insert rows or columns"),
      write("batch_clear_values", "Clear values in one or more ranges"),
      write("update_spreadsheet", "Update spreadsheet content"),
      write("copy_sheet_to_another_spreadsheet", "Copy sheet to another spreadsheet"),
    ],
    docs: "docs/services/google-workspace.md",
  }),
  http({
    id: "slack",
    group: "chat",
    name: "Slack",
    description:
      "Search and read messages, channels and people, and post messages, through Slack's hosted server, as the person who signs in. Signs in with the Slack app this install provides, or else one you create, internal to your workspace.",
    url: "https://mcp.slack.com/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    // User-token scopes of the reads Slack's docs list, `chat:write` to post and `files:write` for its upload actions, which ask.
    oauth: {
      scopes: [
        "search:read.public",
        "search:read.private",
        "search:read.mpim",
        "search:read.im",
        "search:read.files",
        "search:read.users",
        "channels:history",
        "groups:history",
        "mpim:history",
        "im:history",
        "channels:read",
        "groups:read",
        "im:read",
        "mpim:read",
        "users:read",
        "chat:write",
        "files:write",
      ],
      params: {},
      client: "slack",
    },
    evidence: "https://docs.slack.dev/ai/slack-mcp-server",
    // Slack's docs name capabilities and only these two actions, with no read-only mark: every action asks.
    actions: [write("slack_get_file_upload_url", "Get file upload url"), write("slack_complete_file_upload", "Complete file upload")],
    docs: "docs/services/slack.md",
  }),
  http({
    id: "notion",
    group: "files",
    name: "Notion",
    description:
      "Search, read, create and update pages and databases, through Notion's hosted server. Signs in to your Notion workspace, with no client to enter.",
    url: "https://mcp.notion.com/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["default"], params: {}, client: "registers" },
    evidence: SIGNED_IN_LISTING,
    // The actions its signed-in listing marks `readOnlyHint: true`, then the others, which ask.
    actions: [
      read("notion-search", "Search"),
      read("notion-memory-search", "Memory search"),
      read("notion-get-tool-access", "Get tool access"),
      read("notion-fetch", "Fetch"),
      read("notion-download-attachment", "Download attachment"),
      read("notion-get-file-download-urls", "Get file download urls"),
      read("notion-download-skill", "Download skill"),
      read("notion-get-enabled-skills", "Get enabled skills"),
      read("notion-get-comments", "Get comments"),
      read("notion-get-suggested-edit", "Get suggested edit"),
      read("notion-get-async-task", "Get async task"),
      read("notion-get-teams", "Get teams"),
      read("notion-get-groups", "Get groups"),
      read("notion-get-users", "Get users"),
      read("notion-query-data-sources", "Query data sources"),
      read("notion-query-meeting-notes", "Query meeting notes"),
      read("notion-list-pages", "List pages"),
      read("notion-get-version-changes", "Get version changes"),
      read("notion-view-version", "View version"),
      read("notion-list-page-backlinks", "List page backlinks"),
      read("notion-get-sidebar-tabs", "Get sidebar tabs"),
      read("notion-calendar-list-calendars", "Calendar list calendars"),
      read("notion-calendar-list-events", "Calendar list events"),
      read("notion-calendar-list-coworkers-events", "Calendar list coworkers events"),
      read("notion-calendar-list-calendar-resources", "Calendar list calendar resources"),
      read("notion-calendar-list-contacts", "Calendar list contacts"),
      read("notion-get-self", "Get self"),
      read("notion-get-context", "Get context"),
      read("notion-get-data-source-property", "Get data source property"),
      read("notion-get-file-content", "Get file content"),
      read("notion-get-setup-guide", "Get setup guide"),
      write("notion-create-attachment", "Create attachment"),
      write("notion-create-file-upload", "Create file upload"),
      write("notion-create-pages", "Create pages"),
      write("notion-update-page", "Update page"),
      write("notion-delete-pages", "Delete pages"),
      write("notion-delete-databases", "Delete databases"),
      write("notion-restore-pages", "Restore pages"),
      write("notion-convert-page-to-skill", "Convert page to skill"),
      write("notion-upload-skill", "Upload skill"),
      write("notion-update-skill-settings", "Update skill settings"),
      write("notion-complete-mcp-setup", "Complete mcp setup"),
      write("notion-move-pages", "Move pages"),
      write("notion-duplicate-page", "Duplicate page"),
      write("notion-create-database", "Create database"),
      write("notion-create-folder", "Create folder"),
      write("notion-update-folder", "Update folder"),
      write("notion-update-data-source", "Update data source"),
      write("notion-create-comment", "Create comment"),
      write("notion-update-comment", "Update comment"),
      write("notion-delete-comment", "Delete comment"),
      write("notion-set-discussion-resolved", "Set discussion resolved"),
      write("notion-set-comment-reaction", "Set comment reaction"),
      write("notion-create-suggested-edit", "Create suggested edit"),
      write("notion-resolve-suggested-edit", "Resolve suggested edit"),
      write("notion-create-view", "Create view"),
      write("notion-update-view", "Update view"),
      write("notion-restore-version", "Restore version"),
      write("notion-update-sidebar-tabs", "Update sidebar tabs"),
      write("notion-update-page-favorites", "Update page favorites"),
      write("notion-calendar-create-events", "Calendar create events"),
      write("notion-calendar-update-events", "Calendar update events"),
      write("notion-calendar-cancel-events", "Calendar cancel events"),
      write("notion-link-meeting-note-to-calendar-event", "Link meeting note to calendar event"),
      write("notion-convert-to-meetings-database", "Convert to meetings database"),
      write("notion-create-meeting-note", "Create meeting note"),
    ],
  }),
  http({
    id: "linear",
    group: "projects",
    name: "Linear",
    description:
      "Read, create and update issues, projects and comments, through Linear's hosted server. Signs in to your Linear workspace, with no client to enter.",
    url: "https://mcp.linear.app/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["read", "write"], params: {}, client: "registers" },
    evidence: SIGNED_IN_LISTING,
    // The actions its signed-in listing marks `readOnlyHint: true`, then the others, which ask.
    actions: [
      read("ListIssueLabels", "List issue labels"),
      read("ListProjectLabels", "List project labels"),
      read("ListInitiativeLabels", "List initiative labels"),
      read("ListEligibleTeamsForSkillSharing", "List eligible teams for skill sharing"),
      read("ListUserSkills", "List user skills"),
      read("ListTeams", "List teams"),
      read("ListTeamMembers", "List team members"),
      read("SuggestIssueProperties", "Suggest issue properties"),
      read("QueryIssueActivity", "Query issue activity"),
      read("ListIssueTemplates", "List issue templates"),
      read("ListUsers", "List users"),
      read("GetCurrentUser", "Get current user"),
      read("SearchEntities", "Search entities"),
      read("RetrieveEntities", "Retrieve entities"),
      read("DescribeEntityTypes", "Describe entity types"),
      read("CheckTriageResponsibility", "Check triage responsibility"),
      read("SearchDocumentation", "Search documentation"),
      read("ViewImage", "View image"),
      read("ExtractImages", "Extract images"),
      read("ListCycles", "List cycles"),
      read("ListDocumentTemplates", "List document templates"),
      read("ListProjectTemplates", "List project templates"),
      read("ListInboxNotifications", "List inbox notifications"),
      read("SuggestProjectProperties", "Suggest project properties"),
      read("QueryProjectActivity", "Query project activity"),
      read("ListProjects", "List projects"),
      read("AggregateProjects", "Aggregate projects"),
      read("ListProjectViews", "List project views"),
      read("ListProjectUpdates", "List project updates"),
      read("GetProjectUpdateDraft", "Get project update draft"),
      read("ListReviewCriteria", "List review criteria"),
      read("GetRiskAssessment", "Get risk assessment"),
      read("ListAutomations", "List automations"),
      read("ListAutomationRepositories", "List automation repositories"),
      read("ListDocuments", "List documents"),
      read("SuggestDocumentProperties", "Suggest document properties"),
      read("ListTeamResources", "List team resources"),
      read("ListWorkspaceResources", "List workspace resources"),
      read("ListIssues", "List issues"),
      read("ListIssueViews", "List issue views"),
      read("SuggestIconProperties", "Suggest icon properties"),
      read("ReadFile", "Read file"),
      read("ReadSkillGuide", "Read skill guide"),
      write("CreateIssueLabel", "Create issue label"),
      write("UpdateIssueLabel", "Update issue label"),
      write("DeleteIssueLabel", "Delete issue label"),
      write("MergeIssueLabels", "Merge issue labels"),
      write("RetireIssueLabel", "Retire issue label"),
      write("RestoreIssueLabel", "Restore issue label"),
      write("CreateProjectLabel", "Create project label"),
      write("UpdateProjectLabel", "Update project label"),
      write("DeleteProjectLabel", "Delete project label"),
      write("MergeProjectLabels", "Merge project labels"),
      write("RetireProjectLabel", "Retire project label"),
      write("RestoreProjectLabel", "Restore project label"),
      write("CreateInitiativeLabel", "Create initiative label"),
      write("UpdateInitiativeLabel", "Update initiative label"),
      write("DeleteInitiativeLabel", "Delete initiative label"),
      write("MergeInitiativeLabels", "Merge initiative labels"),
      write("RetireInitiativeLabel", "Retire initiative label"),
      write("RestoreInitiativeLabel", "Restore initiative label"),
      write("CreateUserSkill", "Create user skill"),
      write("UpdateUserSkill", "Update user skill"),
      write("DeleteUserSkill", "Delete user skill"),
      write("CreateTeam", "Create team"),
      write("UpdateTeam", "Update team"),
      write("AddTeamMember", "Add team member"),
      write("BulkAddTeamMember", "Bulk add team member"),
      write("UpdateTeamMemberRole", "Update team member role"),
      write("RemoveTeamMember", "Remove team member"),
      write("UpdateIssue", "Update issue"),
      write("BulkUpdateIssue", "Bulk update issue"),
      write("UpdateAttachment", "Update attachment"),
      write("DeleteAttachment", "Delete attachment"),
      write("DeleteIssue", "Delete issue"),
      write("RestoreIssue", "Restore issue"),
      write("CreateAttachmentFromUpload", "Create attachment from upload"),
      write("CreateIssue", "Create issue"),
      write("CreateIssueTemplate", "Create issue template"),
      write("UpdateIssueTemplate", "Update issue template"),
      write("UpdateCycle", "Update cycle"),
      write("UpdatePullRequestReviewFinding", "Update pull request review finding"),
      write("RerunPullRequestReview", "Rerun pull request review"),
      write("CreateDocumentTemplate", "Create document template"),
      write("UpdateDocumentTemplate", "Update document template"),
      write("DeleteDocumentTemplate", "Delete document template"),
      write("CreateProjectTemplate", "Create project template"),
      write("UpdateProjectTemplate", "Update project template"),
      write("UpdateInboxNotification", "Update inbox notification"),
      write("SetReminder", "Set reminder"),
      write("CreateProject", "Create project"),
      write("CreateProjectSlackChannel", "Create project slack channel"),
      write("UpdateProject", "Update project"),
      write("DeleteProject", "Delete project"),
      write("RestoreProject", "Restore project"),
      write("CreateProjectMilestone", "Create project milestone"),
      write("UpdateProjectMilestone", "Update project milestone"),
      write("DeleteProjectMilestone", "Delete project milestone"),
      write("CreateProjectView", "Create project view"),
      write("UpdateProjectView", "Update project view"),
      write("DeleteProjectView", "Delete project view"),
      write("CreateProjectUpdate", "Create project update"),
      write("UpsertProjectUpdateDraft", "Upsert project update draft"),
      write("DeleteProjectUpdateDraft", "Delete project update draft"),
      write("UpdateProjectUpdate", "Update project update"),
      write("DeleteProjectUpdate", "Delete project update"),
      write("SaveReviewCriterion", "Save review criterion"),
      write("DeleteReviewCriterion", "Delete review criterion"),
      write("UpdateRiskAssessment", "Update risk assessment"),
      write("CreateAutomation", "Create automation"),
      write("UpdateAutomation", "Update automation"),
      write("EditAutomation", "Edit automation"),
      write("DeleteAutomation", "Delete automation"),
      write("RunAutomation", "Run automation"),
      write("PostComment", "Post comment"),
      write("EditComment", "Edit comment"),
      write("DeleteComment", "Delete comment"),
      write("ResolveComment", "Resolve comment"),
      write("CreateDocument", "Create document"),
      write("UpdateDocument", "Update document"),
      write("DeleteDocument", "Delete document"),
      write("RestoreDocument", "Restore document"),
      write("ShareDocument", "Share document"),
      write("PinDocument", "Pin document"),
      write("CreateTeamResource", "Create team resource"),
      write("UpdateTeamResource", "Update team resource"),
      write("DeleteTeamResource", "Delete team resource"),
      write("CreateWorkspaceResource", "Create workspace resource"),
      write("UpdateWorkspaceResource", "Update workspace resource"),
      write("DeleteWorkspaceResource", "Delete workspace resource"),
      write("CreateIssueView", "Create issue view"),
      write("UpdateIssueView", "Update issue view"),
      write("DeleteIssueView", "Delete issue view"),
      write("PrepareFileUpload", "Prepare file upload"),
      write("CreateFile", "Create file"),
      write("SubmitToolFeedback", "Submit tool feedback"),
    ],
  }),
  http({
    id: "hubspot",
    group: "customers",
    name: "HubSpot",
    description:
      "Search, read and update CRM records, customer conversations, marketing and sales content, through HubSpot's hosted server, as the person who signs in. Signs in with the HubSpot client this install provides, or else an MCP connector you create in your HubSpot account. Until HubSpot verifies that client, connecting asks you to type “I accept the risk”. HubSpot built it for a signed-in person, not for unattended runs: no poll preset.",
    url: "https://mcp.hubspot.com",
    transport: "streamable-http",
    headers: [],
    settings: [],
    // HubSpot derives the scopes from the connector's tools and the person's grant: none to ask for.
    oauth: { scopes: [], params: {}, client: "hubspot" },
    evidence: SIGNED_IN_LISTING,
    // The 27 tools its server marks read-only run unasked (conversations and communications are the
    // customer messages the description names); the others ask.
    actions: [
      read("crm_property_history", "Crm property history"),
      read("discover_hubspot_schema", "Discover hubspot schema"),
      read("get_aeo_metrics", "Get aeo metrics"),
      read("get_campaign_attribution_reports", "Get campaign attribution reports"),
      read("get_connected_accounts", "Get connected accounts"),
      read("get_content_analytics_report", "Get content analytics report"),
      read("get_conversation_channel_metadata", "Get conversation channel metadata"),
      read("get_crm_objects", "Get crm objects"),
      read("get_file_import_status", "Get file import status"),
      read("get_marketing_email_analytics", "Get marketing email analytics"),
      read("get_organization_details", "Get organization details"),
      read("get_properties", "Get properties"),
      read("get_social_channels", "Get social channels"),
      read("get_social_post_analytics", "Get social post analytics"),
      read("get_user_details", "Get user details"),
      read("query_crm_data", "Query crm data"),
      read("query_segments", "Query segments"),
      read("read_campaign_data", "Read campaign data"),
      read("read_social_posts", "Read social posts"),
      read("search_communications", "Search communications"),
      read("search_conversations", "Search conversations"),
      read("search_crm_objects", "Search crm objects"),
      read("search_files_and_folders", "Search files and folders"),
      read("search_intent_signals", "Search intent signals"),
      read("search_owners", "Search owners"),
      read("search_properties", "Search properties"),
      read("tool_guidance", "Tool guidance"),
      write("import_contacts", "Import contacts"),
      write("import_file_from_url", "Import file from url"),
      write("manage_aeo_prompts", "Manage aeo prompts"),
      write("manage_aeo_recommendations", "Manage aeo recommendations"),
      write("manage_campaign_objects", "Manage campaign objects"),
      write("manage_crm_objects", "Manage crm objects"),
      write("manage_custom_properties", "Manage custom properties"),
      write("manage_landing_page", "Manage landing page"),
      write("manage_marketing_email", "Manage marketing email"),
      write("manage_object_type_activations", "Manage object type activations"),
      write("manage_object_type_renames", "Manage object type renames"),
      write("manage_onboarding", "Manage onboarding"),
      write("manage_pipelines", "Manage pipelines"),
      write("manage_segment", "Manage segment"),
      write("manage_social_posts", "Manage social posts"),
      write("submit_feedback", "Submit feedback"),
      write("upload_file", "Upload file"),
    ],
  }),
  http({
    id: "airtable",
    group: "files",
    name: "Airtable",
    description:
      "List, search, read and change bases, tables, records and automations, through Airtable's hosted server. Signs in to your Airtable account, with no client to enter.",
    url: "https://mcp.airtable.com/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    // Sign-in only: Airtable's developer terms forbid asking for a person's personal access token.
    oauth: {
      scopes: [
        "data.records:read",
        "data.records:write",
        "schema.bases:read",
        "schema.bases:write",
        "data.recordComments:read",
        "data.recordComments:write",
        "workspacesAndBases:read",
      ],
      params: {},
      client: "registers",
    },
    evidence: "https://airtable.com/developers/agents/mcp/tools",
    // The names its docs give, none marked read-only: every action asks.
    actions: [
      write("create_automation", "Create automation"),
      write("delete_automation", "Delete automation"),
      write("fetch_automation_input_data", "Fetch automation input data"),
      write("get_automation", "Get automation"),
      write("get_create_automation_instructions", "Get create automation instructions"),
      write("list_automations", "List automations"),
      write("test_automation_webhook_trigger", "Test automation webhook trigger"),
      write("update_automation", "Update automation"),
      write("create_base", "Create base"),
      write("list_bases", "List bases"),
      write("list_permission_sets", "List permission sets"),
      write("search_bases", "Search bases"),
      write("create_field", "Create field"),
      write("update_field", "Update field"),
      write("get_form_schema", "Get form schema"),
      write("submit_form", "Submit form"),
      write("build_custom_element", "Build custom element"),
      write("create_page", "Create page"),
      write("create_interface", "Create interface"),
      write("delete_interface", "Delete interface"),
      write("delete_page", "Delete page"),
      write("update_page", "Update page"),
      write("list_records_for_page", "List records for page"),
      write("get_record_for_page", "Get record for page"),
      write("get_page_layout", "Get page layout"),
      write("describe_page_element", "Describe page element"),
      write("describe_page_type", "Describe page type"),
      write("describe_custom_element", "Describe custom element"),
      write("list_pages_for_base", "List pages for base"),
      write("create_custom_element", "Create custom element"),
      write("get_custom_element_documentation", "Get custom element documentation"),
      write("update_custom_element_config", "Update custom element config"),
      write("create_records_for_table", "Create records for table"),
      write("delete_records_for_table", "Delete records for table"),
      write("display_records_for_table", "Display records for table"),
      write("list_records_for_table", "List records for table"),
      write("revert_action", "Revert action"),
      write("search_candidate_linked_records", "Search candidate linked records"),
      write("search_records", "Search records"),
      write("update_records_for_table", "Update records for table"),
      write("create_table", "Create table"),
      write("delete_table", "Delete table"),
      write("get_table_schema", "Get table schema"),
      write("list_views_for_table", "List views for table"),
      write("list_tables_for_base", "List tables for base"),
      write("update_table", "Update table"),
      write("list_workspaces", "List workspaces"),
      write("list_external_accounts", "List external accounts"),
    ],
  }),
  http({
    id: "asana",
    group: "projects",
    name: "Asana",
    description:
      "Search and read tasks, projects, portfolios and people, and create and update them, through Asana's hosted server. Signs in with the Asana client this install provides, or else an MCP app you create in Asana's developer console. Asana gives an MCP app full access to what the person who signs in can see and do: only the actions you turn off or set to ask limit it.",
    url: "https://mcp.asana.com/v2/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    // Asana's MCP apps take no scope but `default`; the token reaches every tool, so Dispand's flags are the limit.
    oauth: { scopes: ["default"], params: {}, client: "asana" },
    evidence: "https://developers.asana.com/docs/mcp-tools-reference",
    // The reference's read tools; its write and interactive (preview) tools ask.
    actions: [
      read("search_objects", "Search objects"),
      read("get_task", "Get task"),
      read("get_task_stories", "Get task stories"),
      read("get_tasks", "Get tasks"),
      read("get_my_tasks", "Get my tasks"),
      read("get_notifications", "Get notifications"),
      read("search_tasks", "Search tasks"),
      read("get_project", "Get project"),
      read("get_projects", "Get projects"),
      read("get_portfolio", "Get portfolio"),
      read("get_portfolios", "Get portfolios"),
      read("get_items_for_portfolio", "Get items for portfolio"),
      read("get_status_overview", "Get status overview"),
      read("get_attachments", "Get attachments"),
      read("get_user", "Get user"),
      read("get_me", "Get me"),
      read("get_users", "Get users"),
      read("get_teams", "Get teams"),
      read("get_agent", "Get agent"),
      read("get_workspace_agents", "Get workspace agents"),
      read("get_table", "Get table"),
      read("get_tables", "Get tables"),
      read("get_record", "Get record"),
      read("get_records", "Get records"),
      read("search_records", "Search records"),
      write("create_tasks", "Create tasks"),
      write("create_project", "Create project"),
      write("create_task_from_template", "Create task from template"),
      write("create_project_from_template", "Create project from template"),
      write("update_project", "Update project"),
      write("update_tasks", "Update tasks"),
      write("update_notifications", "Update notifications"),
      write("delete_task", "Delete task"),
      write("add_comment", "Add comment"),
      write("create_project_status_update", "Create project status update"),
      write("create_table", "Create table"),
      write("update_table", "Update table"),
      write("create_records", "Create records"),
      write("update_records", "Update records"),
      write("delete_record", "Delete record"),
      write("add_record_comment", "Add record comment"),
      write("create_task_preview", "Create task preview"),
      write("create_project_preview", "Create project preview"),
      write("search_tasks_preview", "Search tasks preview"),
    ],
  }),
  http({
    id: "clickup",
    group: "projects",
    name: "ClickUp",
    description:
      "Search and read tasks, docs, chat and time entries, and change them, through ClickUp's hosted server. Signs in to your ClickUp account, with no client to enter. ClickUp gives no refresh token: when the tool asks to re-authorize, sign in again.",
    url: "https://mcp.clickup.com/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["read", "write"], params: {}, client: "registers" },
    evidence: "https://developer.clickup.com/docs/mcp-tools",
    // The tools ClickUp types Read; every other one asks. No poll preset: no refresh token, and a daily cap on calls.
    actions: [
      read("clickup_get_task", "Get task"),
      read("clickup_filter_tasks", "Filter tasks"),
      read("clickup_get_custom_fields", "Get custom fields"),
      read("clickup_get_current_time_entry", "Get current time entry"),
      read("clickup_get_time_entries", "Get time entries"),
      read("clickup_get_task_time_in_status", "Get task time in status"),
      read("clickup_get_bulk_tasks_time_in_status", "Get bulk tasks time in status"),
      read("clickup_download_task_attachment", "Download task attachment"),
      read("clickup_get_task_comments", "Get task comments"),
      read("clickup_get_threaded_comments", "Get threaded comments"),
      read("clickup_list_document_pages", "List document pages"),
      read("clickup_get_document_pages", "Get document pages"),
      read("clickup_list_document_page_attachments", "List document page attachments"),
      read("clickup_download_document_page_attachment", "Download document page attachment"),
      read("clickup_get_chat_channels", "Get chat channels"),
      read("clickup_get_chat_channel_messages", "Get chat channel messages"),
      read("clickup_get_chat_message_replies", "Get chat message replies"),
      read("clickup_get_list", "Get list"),
      read("clickup_get_folder", "Get folder"),
      read("clickup_search_reminders", "Search reminders"),
      read("clickup_get_workspace_hierarchy", "Get workspace hierarchy"),
      read("clickup_get_workspace_members", "Get workspace members"),
      read("clickup_find_member_by_name", "Find member by name"),
      read("clickup_resolve_assignees", "Resolve assignees"),
      read("clickup_get_user", "Get user"),
      read("clickup_search", "Search"),
      read("clickup_get_brain_response", "Get brain response", { ask: true }),
      read("clickup_get_brain_controls", "Get brain controls"),
      read("clickup_get_brain_upload", "Get brain upload"),
      read("clickup_get_operators", "Get operators"),
      read("clickup_get_schema", "Get schema"),
    ],
  }),
  http({
    id: "monday",
    group: "projects",
    name: "monday.com",
    description:
      "Read boards, items, updates and docs, and change them, through monday.com's hosted server. Signs in to your monday.com account, with no client to enter; an admin of that account approves Dispand the first time.",
    url: "https://mcp.monday.com/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    // No scope asked: monday.com grants what its admin approved.
    oauth: { scopes: [], params: {}, client: "registers" },
    evidence: SIGNED_IN_LISTING,
    // The actions its signed-in listing marks `readOnlyHint: true`, then the others, which ask; so do `link_board_items_workflow`, which links items, and the ones that start an AI planner, workflow agent, Vibe app or onboarding, which may act or spend on monday.com's side.
    actions: [
      read("search", "Search"),
      read("get_user_context", "Get user context"),
      read("get_board_info", "Get board info"),
      read("get_board_items_page", "Get board items page"),
      read("get_column_type_info", "Get column type info"),
      read("get_board_activity", "Get board activity"),
      read("get_activity_logs", "Get activity logs"),
      read("list_users_and_teams", "List users and teams"),
      read("workspace_info", "Workspace info"),
      read("list_workspaces", "List workspaces"),
      read("read_docs", "Read docs"),
      read("all_api_read", "All api read"),
      read("get_graphql_schema", "Get graphql schema"),
      read("get_type_details", "Get type details"),
      read("all_widgets_schema", "All widgets schema"),
      read("get_form", "Get form"),
      read("list_automations", "List automations"),
      read("get_automation_runs", "Get automation runs"),
      read("get_automation_statistics", "Get automation statistics"),
      read("invoke_process_planner", "Invoke process planner", { ask: true }),
      read("invoke_workflow_reader", "Invoke workflow reader", { ask: true }),
      read("validate_workflow", "Validate workflow"),
      read("get_run_once_trigger_entities", "Get run once trigger entities"),
      read("get_workflow_run_once_status", "Get workflow run once status"),
      read("get_sprint_summary", "Get sprint summary"),
      read("get_sprints_metadata", "Get sprints metadata"),
      read("get_monday_dev_sprints_boards", "Get monday dev sprints boards"),
      read("board_insights", "Board insights"),
      read("get_updates", "Get updates"),
      read("get_meetings_content", "Get meetings content"),
      read("explore_meetings", "Explore meetings"),
      read("search_meetings_content", "Search meetings content"),
      read("list_meeting_action_items", "List meeting action items"),
      read("get_assets", "Get assets"),
      read("list_agents_in_account", "List agents in account"),
      read("agent_catalog", "Agent catalog"),
      read("vibe_get", "Vibe get"),
      read("vibe_list", "Vibe list"),
      read("vibe_ask", "Vibe ask", { ask: true }),
      read("get_action", "Get action"),
      read("list_actions", "List actions"),
      read("get_monday_knowledge", "Get monday knowledge"),
      read("discover_public_brains", "Discover public brains"),
      read("get_public_brain_files_index", "Get public brain files index"),
      read("get_public_brain_file", "Get public brain file"),
      read("show-table", "Show table"),
      read("show-table-preview", "Show table preview"),
      read("show-chart", "Show chart"),
      read("show-assign", "Show assign"),
      read("show-battery", "Show battery"),
      read("show-monday", "Show monday"),
      read("show-doc", "Show doc"),
      read("onboard_to_monday", "Onboard to monday", { ask: true }),
      read("list_upcoming_meetings", "List upcoming meetings"),
      read("get_notetaker_settings", "Get notetaker settings"),
      write("submit_bug_or_feature_request", "Submit bug or feature request"),
      write("create_item", "Create item"),
      write("create_items", "Create items"),
      write("create_board", "Create board"),
      write("create_column", "Create column"),
      write("update_column", "Update column"),
      write("create_group", "Create group"),
      write("create_update", "Create update"),
      write("create_updates", "Create updates"),
      write("create_doc", "Create doc"),
      write("update_doc", "Update doc"),
      write("all_monday_api", "All monday api"),
      write("all_api_write", "All api write"),
      write("create_widget", "Create widget"),
      write("create_dashboard", "Create dashboard"),
      write("create_form", "Create form"),
      write("update_form", "Update form"),
      write("form_questions_editor", "Form questions editor"),
      write("create_form_submission", "Create form submission"),
      write("create_workspace", "Create workspace"),
      write("update_workspace", "Update workspace"),
      write("create_folder", "Create folder"),
      write("update_folder", "Update folder"),
      write("move_object", "Move object"),
      write("change_item_column_values", "Change item column values"),
      write("update_items", "Update items"),
      write("manage_automations", "Manage automations"),
      write("create_automation", "Create automation"),
      write("create_workflow", "Create workflow"),
      write("invoke_workflow_expert", "Invoke workflow expert"),
      write("invoke_workflow_updater", "Invoke workflow updater"),
      write("manage_workflow_permissions", "Manage workflow permissions"),
      write("delete_workflow", "Delete workflow"),
      write("run_workflow_once", "Run workflow once"),
      write("stop_workflow_run_once", "Stop workflow run once"),
      write("create_notification", "Create notification"),
      write("get_asset_upload_url", "Get asset upload url"),
      write("finalize_asset_upload", "Finalize asset upload"),
      write("create_view", "Create view"),
      write("update_view", "Update view"),
      write("create_view_table", "Create view table"),
      write("update_view_table", "Update view table"),
      write("manage_agent", "Manage agent"),
      write("manage_agent_triggers", "Manage agent triggers"),
      write("manage_agent_jobs", "Manage agent jobs"),
      write("manage_agent_skills", "Manage agent skills"),
      write("manage_agent_tools", "Manage agent tools"),
      write("create_agent", "Create agent"),
      write("manage_agent_knowledge", "Manage agent knowledge"),
      write("connect_external_agent", "Connect external agent"),
      write("vibe_create", "Vibe create"),
      write("vibe_update", "Vibe update"),
      write("vibe_publication", "Vibe publication"),
      write("vibe_delete", "Vibe delete"),
      write("vibe_rename", "Vibe rename"),
      write("vibe_duplicate", "Vibe duplicate"),
      write("vibe_collaborators", "Vibe collaborators"),
      write("execute_code", "Execute code"),
      write("create_action", "Create action"),
      write("update_action", "Update action"),
      write("delete_action", "Delete action"),
      write("run_action", "Run action"),
      write("delete_view", "Delete view"),
      write("check-integration-connection-status", "Check integration connection status"),
      write("show_connect_integration", "Show connect integration"),
      write("invite_users", "Invite users"),
      write("get_workflow_editor_link", "Get workflow editor link"),
      write("vibe_answer", "Vibe answer"),
      write("vibe_edit_code", "Vibe edit code"),
      write("record_meeting", "Record meeting"),
      write("skip_meeting", "Skip meeting"),
      write("update_notetaker_settings", "Update notetaker settings"),
      write("link_board_items_workflow", "Link board items workflow"),
    ],
  }),
  http({
    id: "todoist",
    group: "projects",
    name: "Todoist",
    description:
      "Find and read tasks, projects, comments and activity, and add and change them, through Todoist's hosted server. Signs in to your Todoist account, with no client to enter.",
    url: "https://ai.todoist.net/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["data:read_write"], params: {}, client: "registers" },
    evidence: "https://github.com/todoist/todoist-mcp/tree/8bc0532df67a61a3343f2b1649a39227bf348eda/src/tools",
    // The tools its source marks read-only; every other one asks, `analyze-project-health` and `export-project` too.
    actions: [
      read("find-tasks", "Find tasks"),
      read("find-tasks-by-date", "Find tasks by date"),
      read("find-completed-tasks", "Find completed tasks"),
      read("find-projects", "Find projects"),
      read("find-folders", "Find folders"),
      read("find-sections", "Find sections"),
      read("find-comments", "Find comments"),
      read("find-reminders", "Find reminders"),
      read("find-labels", "Find labels"),
      read("find-filters", "Find filters"),
      read("find-templates", "Find templates"),
      read("find-project-collaborators", "Find project collaborators"),
      read("find-activity", "Find activity"),
      read("fetch-object", "Fetch object"),
      read("view-attachment", "View attachment"),
      read("user-info", "User info"),
      read("get-user-status", "Get user status"),
      read("list-workspaces", "List workspaces"),
      read("get-overview", "Get overview"),
      read("get-productivity-stats", "Get productivity stats"),
      read("get-project-activity-stats", "Get project activity stats"),
      read("get-project-health", "Get project health"),
      read("get-workspace-insights", "Get workspace insights"),
      read("search", "Search"),
      read("fetch", "Fetch"),
    ],
  }),
  http({
    id: "stripe",
    group: "customers",
    name: "Stripe",
    description:
      "Read your Stripe data and search its API and documentation, and, asking each time, write to the API and move money, through Stripe's hosted server. Signs in to your Stripe account, with no client to enter, for 14 days at most; a Stripe admin may have to allow MCP access first.",
    url: "https://mcp.stripe.com",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["mcp"], params: {}, client: "registers" },
    evidence: "https://docs.stripe.com/mcp",
    // Reads: the tools its docs describe as reading or searching only. Everything that writes, moves money or creates an obligation asks.
    actions: [
      read("stripe_api_read", "Read data with any Stripe API GET method"),
      read("stripe_api_search", "Search for Stripe API methods by keyword"),
      read("stripe_api_details", "Get detailed parameter information for a specific Stripe API method"),
      read("search_stripe_documentation", "Search the Stripe documentation"),
      read("get_stripe_account_info", "Retrieve account"),
      write("stripe_api_write", "Stripe api write"),
      write("send_money", "Send money"),
      write("transfer_money", "Transfer money"),
      write("convert_currency", "Convert currency"),
      write("setup_recipient", "Setup recipient"),
      write("atlas_company_formation", "Atlas company formation"),
      write("get_balance_summary", "Get balance summary"),
      write("stripe_analytics", "Stripe analytics"),
      write("stripe_directory_search", "Stripe directory search"),
      write("stripe_implementation_planner", "Stripe implementation planner"),
      write("send_stripe_feedback", "Send stripe feedback"),
    ],
  }),
  http({
    id: "intercom",
    group: "customers",
    name: "Intercom",
    description:
      "Search and read conversations, contacts, companies and help articles, and add notes or update them, through Intercom's hosted server, for workspaces hosted in the US. Signs in to your Intercom workspace, with no client to enter; Intercom must first allow your Dispand's sign-in address, unless Dispand runs on localhost.",
    url: "https://mcp.intercom.com/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["mcp", "operator"], params: {}, client: "registers" },
    evidence: "https://developers.intercom.com/docs/guides/fin-operator-mcp",
    // Only the two Fin Operator reads carry a read-only mark (its guide's annotation table); every core action asks.
    actions: [
      read("get_operator_response", "Get Fin Operator's response"),
      read("get_proposal_details", "Show what each pending Fin Operator proposal would change"),
      write("send_operator_message", "Send operator message"),
      write("apply_proposals", "Apply proposals"),
      write("reject_proposals", "Reject proposals"),
      write("search", "Search"),
      write("fetch", "Fetch"),
      write("search_conversations", "Search conversations"),
      write("get_conversation", "Get conversation"),
      write("search_contacts", "Search contacts"),
      write("get_contact", "Get contact"),
      write("list_companies", "List companies"),
      write("get_company", "Get company"),
      write("list_articles", "List articles"),
      write("search_articles", "Search articles"),
      write("get_article", "Get article"),
      write("create_article", "Create article"),
      write("update_article", "Update article"),
      write("list_audiences", "List audiences"),
      write("list_admins", "List admins"),
      write("list_teams", "List teams"),
      write("add_internal_note", "Add internal note"),
      write("update_conversation", "Update conversation"),
      write("submit_mcp_feedback", "Submit mcp feedback"),
    ],
  }),
  http({
    id: "intercom-eu",
    group: "customers",
    name: "Intercom (EU)",
    description:
      "Search and read conversations, contacts, companies and help articles, and add notes or update them, through Intercom's hosted server, for workspaces hosted in the EU. Signs in to your Intercom workspace, with no client to enter; Intercom must first allow your Dispand's sign-in address, unless Dispand runs on localhost.",
    url: "https://mcp.eu.intercom.com/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["mcp", "operator"], params: {}, client: "registers" },
    evidence: "https://developers.intercom.com/docs/guides/fin-operator-mcp",
    // Only the two Fin Operator reads carry a read-only mark (its guide's annotation table); every core action asks.
    actions: [
      read("get_operator_response", "Get Fin Operator's response"),
      read("get_proposal_details", "Show what each pending Fin Operator proposal would change"),
      write("send_operator_message", "Send operator message"),
      write("apply_proposals", "Apply proposals"),
      write("reject_proposals", "Reject proposals"),
      write("search", "Search"),
      write("fetch", "Fetch"),
      write("search_conversations", "Search conversations"),
      write("get_conversation", "Get conversation"),
      write("search_contacts", "Search contacts"),
      write("get_contact", "Get contact"),
      write("list_companies", "List companies"),
      write("get_company", "Get company"),
      write("list_articles", "List articles"),
      write("search_articles", "Search articles"),
      write("get_article", "Get article"),
      write("create_article", "Create article"),
      write("update_article", "Update article"),
      write("list_audiences", "List audiences"),
      write("list_admins", "List admins"),
      write("list_teams", "List teams"),
      write("add_internal_note", "Add internal note"),
      write("update_conversation", "Update conversation"),
      write("submit_mcp_feedback", "Submit mcp feedback"),
    ],
  }),
  http({
    id: "zapier",
    group: "automation",
    name: "Zapier",
    description:
      "Run the actions you enable in your Zapier account, across the apps Zapier connects, through Zapier's hosted server. Signs in to your Zapier account, with no client to enter. Its reads of your Zapier setup run without asking; running an action asks, and may use Zapier tasks.",
    url: "https://mcp.zapier.com/api/v1/connect",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["openid", "profile", "email"], params: {}, client: "registers" },
    evidence: SIGNED_IN_LISTING,
    // The actions its signed-in listing (agentic mode) marks `readOnlyHint: true`, but `execute_zapier_read_action`, which runs against any app the person connected: it asks, as the others below and any undeclared one do.
    actions: [
      read("discover_zapier_actions", "Discover zapier actions"),
      read("inspect_zapier_actions", "Inspect zapier actions"),
      read("list_zapier_connections", "List zapier connections"),
      read("list_zapier_skills", "List zapier skills"),
      read("get_zapier_skill", "Get zapier skill"),
      read("list_workflows", "List workflows"),
      read("get_workflow", "Get workflow"),
      read("list_workflow_runs", "List workflow runs"),
      read("check_workflow_run", "Check workflow run"),
      read("get_run_output", "Get run output"),
      read("list_workflow_versions", "List workflow versions"),
      read("get_workflow_version", "Get workflow version"),
      read("list_workflow_drafts", "List workflow drafts"),
      read("get_workflow_draft", "Get workflow draft"),
      read("get_trigger_run", "Get trigger run"),
      read("search_triggers", "Search triggers"),
      read("get_trigger_fields", "Get trigger fields"),
      read("get_trigger_field_choices", "Get trigger field choices"),
      read("list_vfs_directory", "List vfs directory"),
      read("read_vfs_file", "Read vfs file"),
      read("list_live_dashboards", "List live dashboards"),
      read("get_live_dashboard", "Get live dashboard"),
      read("get_configuration_url", "Get configuration url"),
      read("execute_zapier_read_action", "Execute zapier read action", { ask: true }),
      write("enable_zapier_action", "Enable zapier action"),
      write("disable_zapier_action", "Disable zapier action"),
      write("execute_zapier_write_action", "Execute zapier write action"),
      write("manage_zapier_connections", "Manage zapier connections"),
      write("auto_provision_mcp", "Auto provision mcp"),
      write("create_zapier_skill", "Create zapier skill"),
      write("update_zapier_skill", "Update zapier skill"),
      write("delete_zapier_skill", "Delete zapier skill"),
      write("write_code_action", "Write code action"),
      write("send_feedback", "Send feedback"),
    ],
  }),
  http({
    id: "gitlab",
    group: "code",
    name: "GitLab",
    description:
      "Projects, issues, merge requests, pipelines and repository files on GitLab.com, through GitLab's hosted server. Signs in to your GitLab account, with no client to enter; an owner of your top-level group must first allow the MCP server.",
    url: "https://gitlab.com/api/v4/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["mcp"], params: {}, client: "registers" },
    evidence: "https://docs.gitlab.com/user/model_context_protocol/mcp_server_tools/",
    // Names its tools reference gives, none marked read-only: every action asks.
    actions: [
      write("list_projects", "List projects"),
      write("get_project", "Get project"),
      write("get_issue", "Get issue"),
      write("list_merge_requests", "List merge requests"),
      write("get_merge_request_diffs", "Get merge request diffs"),
      write("list_pipelines", "List pipelines"),
      write("get_repository_file", "Get repository file"),
      write("save_merge_request", "Save merge request"),
      write("save_note", "Save note"),
      write("manage_pipeline", "Manage pipeline"),
      write("delete_pipeline", "Delete pipeline"),
    ],
  }),
  http({
    id: "sentry",
    group: "code",
    name: "Sentry",
    description:
      "Search and read issues, events, traces, releases and monitors, and update issues and alerts, through Sentry's hosted server. Signs in to your Sentry account, with no client to enter.",
    url: "https://mcp.sentry.dev/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    // Sentry's server asks for the scopes it needs.
    oauth: { scopes: [], params: {}, client: "registers" },
    evidence: "https://github.com/getsentry/sentry-mcp/tree/8a739ae2/packages/mcp-core/src/tools",
    // The tools its source marks `readOnlyHint: true`; the writes below, and any other, ask.
    actions: [
      read("find_alert_rules", "Find alert rules"),
      read("find_dashboards", "Find dashboards"),
      read("find_dropped_events", "Find dropped events"),
      read("find_dsns", "Find dsns"),
      read("find_metric_monitors", "Find metric monitors"),
      read("find_monitors", "Find monitors"),
      read("find_organizations", "Find organizations"),
      read("find_project_members", "Find project members"),
      read("find_projects", "Find projects"),
      read("find_related_issues", "Find related issues"),
      read("find_releases", "Find releases"),
      read("find_teams", "Find teams"),
      read("find_uptime_monitors", "Find uptime monitors"),
      read("get_agent_conversation_details", "Get agent conversation details"),
      read("get_alert_options", "Get alert options"),
      read("get_alert_rule", "Get alert rule"),
      read("get_dashboard_details", "Get dashboard details"),
      read("get_doc", "Get doc"),
      read("get_event_attachment", "Get event attachment"),
      read("get_event_stacktrace", "Get event stacktrace"),
      read("get_explore_saved_query", "Get explore saved query"),
      read("get_issue_activity", "Get issue activity"),
      read("get_issue_breadcrumbs", "Get issue breadcrumbs"),
      read("get_issue_details", "Get issue details"),
      read("get_issue_tag_values", "Get issue tag values"),
      read("get_issue_user_reports", "Get issue user reports"),
      read("get_latest_base_snapshot", "Get latest base snapshot"),
      read("get_metric_monitor_details", "Get metric monitor details"),
      read("get_monitor_details", "Get monitor details"),
      read("get_profile", "Get profile"),
      read("get_profile_details", "Get profile details"),
      read("get_release_details", "Get release details"),
      read("get_replay_details", "Get replay details"),
      read("get_sentry_mcp_info", "Get sentry mcp info"),
      read("get_sentry_resource", "Get sentry resource"),
      read("get_snapshot", "Get snapshot"),
      read("get_snapshot_image", "Get snapshot image"),
      read("get_span_details", "Get span details"),
      read("get_trace_details", "Get trace details"),
      read("get_uptime_monitor_details", "Get uptime monitor details"),
      read("render_issue_chart", "Render issue chart"),
      read("render_sentry_chart", "Render sentry chart"),
      read("search_agent_conversations", "Search agent conversations"),
      read("search_agent_names", "Search agent names"),
      read("search_docs", "Search docs", { ask: true }),
      read("search_issue_events", "Search issue events"),
      read("search_issues", "Search issues"),
      read("whoami", "Whoami"),
      read("search_errors", "Search errors"),
      read("search_events", "Search events"),
      read("search_logs", "Search logs"),
      read("search_metrics", "Search metrics"),
      read("search_profiles", "Search profiles"),
      read("search_replays", "Search replays"),
      read("search_traces", "Search traces"),
      read("search_attributes", "Search attributes"),
      write("add_issue_note", "Add issue note"),
      write("update_issue", "Update issue"),
      write("link_issue", "Link issue"),
      write("unlink_issue", "Unlink issue"),
      write("analyze_issue_with_seer", "Analyze issue with seer"),
      write("approve_snapshot", "Approve snapshot"),
      write("submit_feedback_to_sentry_team", "Submit feedback to sentry team"),
      write("onboarding_status_update", "Onboarding status update"),
    ],
  }),
  http({
    id: "context7",
    group: "code",
    name: "Context7",
    description: "Up-to-date documentation and code examples of libraries, free at a limited rate and with no sign-in. Each call asks.",
    url: "https://mcp.context7.com/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    evidence: OPEN_LISTING,
    // Both read only, as its listing marks them, but both take the agent's question, which can hold what the Job read: both ask.
    actions: [
      read("resolve-library-id", "Resolve a library name to its Context7 id", { ask: true }),
      read("query-docs", "Query a library's documentation", { ask: true }),
    ],
  }),
  http({
    id: "supabase",
    group: "code",
    name: "Supabase",
    description:
      "Tables, migrations, logs, advisors and edge functions of your Supabase projects, with SQL run as a read-only database user, through Supabase's hosted server. Signs in to your Supabase organization, with no client to enter.",
    // `read_only=true`: SQL runs as a read-only Postgres user, as Supabase advises for a project holding real data.
    url: "https://mcp.supabase.com/mcp?read_only=true",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: [], params: {}, client: "registers" },
    evidence: "https://github.com/supabase-community/supabase-mcp/tree/ddf0d62/packages/mcp-server-supabase/src/tools",
    // The tools its source marks `readOnlyHint: true`, but its interface views; `execute_sql` and every write ask.
    actions: [
      read("list_tables", "List tables"),
      read("list_extensions", "List extensions"),
      read("list_migrations", "List migrations"),
      read("get_issues", "Get issues"),
      read("get_logs", "Get logs"),
      read("query_logs", "Query logs"),
      read("get_advisors", "Get advisors"),
      read("get_project_url", "Get project url"),
      read("get_publishable_keys", "Get publishable keys"),
      read("generate_typescript_types", "Generate typescript types"),
      read("list_edge_functions", "List edge functions"),
      read("get_edge_function", "Get edge function"),
      read("search_docs", "Search docs", { ask: true }),
      read("list_organizations", "List organizations"),
      read("get_organization", "Get organization"),
      read("list_projects", "List projects"),
      read("get_project", "Get project"),
      read("get_cost", "Get cost"),
      read("confirm_cost", "Confirm cost"),
      read("list_branches", "List branches"),
      read("list_storage_buckets", "List storage buckets"),
      read("get_storage_config", "Get storage config"),
      read("list_notebooks", "List notebooks"),
      read("get_notebook", "Get notebook"),
      write("execute_sql", "Execute sql"),
      write("apply_migration", "Apply migration"),
      write("deploy_edge_function", "Deploy edge function"),
      write("create_edge_function_secret", "Create edge function secret"),
      write("create_project", "Create project"),
      write("pause_project", "Pause project"),
      write("restore_project", "Restore project"),
      write("create_branch", "Create branch"),
      write("delete_branch", "Delete branch"),
      write("merge_branch", "Merge branch"),
      write("reset_branch", "Reset branch"),
      write("rebase_branch", "Rebase branch"),
      write("update_storage_config", "Update storage config"),
      write("create_notebook", "Create notebook"),
      write("delete_notebook", "Delete notebook"),
      write("run_notebook", "Run notebook"),
      write("submit_feedback", "Submit feedback"),
      write("delete_feedback", "Delete feedback"),
    ],
  }),
  http({
    id: "salesforce",
    group: "customers",
    name: "Salesforce",
    description:
      "Query and read records of your Salesforce org, read only, through Salesforce's hosted sObject Reads server. Signs in with the client Salesforce creates when your admin registers Dispand as an agent.",
    url: "https://api.salesforce.com/platform/mcp/v1/platform/sobject-reads",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["mcp_api", "refresh_token"], params: {}, client: "own" },
    // Salesforce says this server has no tool that creates, updates or deletes a record, but its listing needs a sign-in: its two documented names ask until a person lets them run.
    actions: [write("getUserInfo", "Get user info"), write("describeGlobal", "Describe global")],
  }),
  http({
    id: "dropbox",
    group: "files",
    name: "Dropbox",
    description:
      "List, search, read and change files and folders, shared links and file requests, through Dropbox's hosted server. Signs in with the Dropbox app this install provides, or else one you create in its App Console.",
    url: "https://mcp.dropbox.com/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: {
      scopes: [
        "account_info.read",
        "files.metadata.read",
        "files.content.read",
        "files.content.write",
        "sharing.read",
        "sharing.write",
        "file_requests.read",
        "file_requests.write",
      ],
      // Dropbox gives a refresh token only when asked for offline access; without it the sign-in lasts hours.
      params: { token_access_type: "offline" },
      client: "dropbox",
    },
    evidence: "https://help.dropbox.com/integrations/connect-dropbox-mcp-server",
    // Names from its docs, none marked read-only: every action asks.
    actions: [
      write("ListFolder", "List folder"),
      write("GetFileMetadata", "Get file metadata"),
      write("GetFileContent", "Get file content"),
      write("GetUsageAndQuota", "Get usage and quota"),
      write("Search", "Search"),
      write("WhoAmI", "Who am i"),
      write("ListSharedLinks", "List shared links"),
      write("GetSharedLinkMetadata", "Get shared link metadata"),
      write("GetFileRequest", "Get file request"),
      write("ListFileRequests", "List file requests"),
      write("ListFileRevisions", "List file revisions"),
      write("ListRestoreEvents", "List restore events"),
      write("CheckJobStatus", "Check job status"),
      write("DownloadLink", "Download link"),
      write("GetTranscript", "Get transcript"),
      write("GetMarkdown", "Get markdown"),
      write("CreateFolder", "Create folder"),
      write("CreateFile", "Create file"),
      write("CreateSharedLink", "Create shared link"),
      write("Copy", "Copy"),
      write("Move", "Move"),
      write("Delete", "Delete"),
      write("CreateFileRequest", "Create file request"),
      write("RestoreFileRevision", "Restore file revision"),
      write("RestoreFolder", "Restore folder"),
    ],
  }),
  http({
    id: "box",
    group: "files",
    name: "Box",
    description:
      "Read files, folders, comments, tasks and hubs, and change them, through Box's hosted server. Signs in with the Box client this install provides, or else the integration credentials a Box admin creates for its MCP server.",
    url: "https://mcp.box.com",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["root_readwrite", "ai.readwrite"], params: {}, client: "box" },
    evidence: "https://developer.box.com/guides/box-mcp/tools",
    // The tools its docs list under Read-only; search, Box AI and every write ask.
    actions: [
      read("get_download_url", "Get download url"),
      read("get_file_content", "Get file content"),
      read("get_file_details", "Get file details"),
      read("get_file_preview", "Get file preview"),
      read("get_folder_details", "Get folder details"),
      read("get_preview_page", "Get preview page"),
      read("list_folder_content_by_folder_id", "List folder content by folder id"),
      read("list_file_comments", "List file comments"),
      read("list_item_collaborations", "List item collaborations"),
      read("list_tasks", "List tasks"),
      read("get_hub_details", "Get hub details"),
      read("get_hub_items", "Get hub items"),
      read("list_hubs", "List hubs"),
      read("get_docgen_template_by_id", "Get docgen template by id"),
      read("list_docgen_templates", "List docgen templates"),
    ],
  }),
  http({
    id: "zoom",
    group: "chat",
    name: "Zoom",
    description:
      "Search meetings, recordings, notes and docs, and create and change meetings, through Zoom's hosted server. Signs in with the Zoom app this install provides, or else a General app you build in the Zoom App Marketplace.",
    url: "https://mcp.zoom.us/mcp/zoom/streamable",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: [], params: {}, client: "zoom" },
    evidence: "https://developers.zoom.us/docs/mcp/zoom/",
    // Names from its docs, none marked read-only: every action asks. The scopes are the app's own.
    actions: [
      write("ask", "Ask"),
      write("search", "Search"),
      write("search_describe_capabilities", "Search describe capabilities"),
      write("search_meetings", "Search meetings"),
      write("get_meeting_assets", "Get meeting assets"),
      write("recordings_list", "Recordings list"),
      write("get_recording_resource", "Get recording resource"),
      write("my_notes_get_note_content", "My notes get note content"),
      write("get_file_content", "Get file content"),
      write("hub_get_file_content", "Hub get file content"),
      write("canvas_list_file_collaborators", "Canvas list file collaborators"),
      write("meeting_create", "Meeting create"),
      write("meeting_update", "Meeting update"),
      write("meeting_delete", "Meeting delete"),
      write("in_meeting_control", "In meeting control"),
      write("create_new_file_with_markdown", "Create new file with markdown"),
      write("hub_create_file_from_content", "Hub create file from content"),
      write("canvas_add_file_collaborators", "Canvas add file collaborators"),
      write("canvas_modify_file_collaborator_role", "Canvas modify file collaborator role"),
      write("canvas_remove_file_collaborator", "Canvas remove file collaborator"),
      write("capabilities_discover", "Capabilities discover"),
      write("capabilities_describe", "Capabilities describe"),
      write("capabilities_invoke_read", "Capabilities invoke read"),
      write("capabilities_invoke_write", "Capabilities invoke write"),
    ],
  }),
  http({
    id: "calendly",
    group: "mail",
    name: "Calendly",
    description:
      "Read event types, bookings, availability, routing forms, contacts and Notetaker recaps, and book, cancel or change them, through Calendly's hosted server. Signs in to your Calendly account, with no client to enter.",
    url: "https://mcp.calendly.com/",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: [], params: {}, client: "registers" },
    evidence: "https://developer.calendly.com/docs/mcp/supported-tools",
    // Names from its docs, which don't show the tools' read-only marks: every action asks. Calendly attaches the scopes itself.
    actions: [
      write("event_types-list_event_types", "Event types list event types"),
      write("event_types-get_event_type", "Event types get event type"),
      write("event_types-list_event_type_available_times", "Event types list event type available times"),
      write("event_types-list_event_type_availability_schedule", "Event types list event type availability schedule"),
      write("locations-list_user_meeting_locations", "Locations list user meeting locations"),
      write("meetings-list_events", "Meetings list events"),
      write("meetings-get_event", "Meetings get event"),
      write("meetings-list_event_invitees", "Meetings list event invitees"),
      write("meetings-get_event_invitee", "Meetings get event invitee"),
      write("availability-list_user_availability_schedules", "Availability list user availability schedules"),
      write("availability-get_user_availability_schedule", "Availability get user availability schedule"),
      write("availability-list_user_busy_times", "Availability list user busy times"),
      write("meetings-get_invitee_no_show", "Meetings get invitee no show"),
      write("routing_forms-list_routing_forms", "Routing forms list routing forms"),
      write("routing_forms-get_routing_form", "Routing forms get routing form"),
      write("routing_forms-list_routing_form_submissions", "Routing forms list routing form submissions"),
      write("routing_forms-get_routing_form_submission", "Routing forms get routing form submission"),
      write("users-get_current_user", "Users get current user"),
      write("users-get_user", "Users get user"),
      write("organizations-get_organization", "Organizations get organization"),
      write("organizations-list_organization_memberships", "Organizations list organization memberships"),
      write("organizations-get_organization_membership", "Organizations get organization membership"),
      write("organizations-list_organization_invitations", "Organizations list organization invitations"),
      write("notetaker-list_recaps", "Notetaker list recaps"),
      write("notetaker-get_recap", "Notetaker get recap"),
      write("notetaker-get_recap_transcript", "Notetaker get recap transcript"),
      write("contacts-list_contacts", "Contacts list contacts"),
      write("contacts-get_contact", "Contacts get contact"),
      write("contacts-list_custom_fields", "Contacts list custom fields"),
      write("contact_lists-get_contact_lists", "Contact lists get contact lists"),
      write("notes-get_notes", "Notes get notes"),
    ],
  }),
  http({
    id: "fireflies",
    group: "chat",
    name: "Fireflies",
    description:
      "Search and read meeting transcripts, summaries and soundbites, and share or change meetings, through Fireflies' hosted server. Signs in to your Fireflies account, with no client to enter.",
    url: "https://api.fireflies.ai/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: [], params: {}, client: "registers" },
    evidence: "https://docs.fireflies.ai/mcp-tools/overview",
    // The tools its index gives Read access; the Write ones, and `fred_session_interact` (read or write), ask. No poll preset: its date filter counts whole days.
    actions: [
      read("fireflies_search", "Search"),
      read("fireflies_get_transcripts", "Get transcripts"),
      read("fireflies_get_transcript", "Get transcript"),
      read("fireflies_fetch", "Fetch"),
      read("fireflies_get_summary", "Get summary"),
      read("fireflies_get_active_meetings", "Get active meetings"),
      read("fireflies_get_analytics", "Get analytics"),
      read("fireflies_list_channels", "List channels"),
      read("fireflies_get_channel", "Get channel"),
      read("fireflies_get_soundbites", "Get soundbites"),
      read("fireflies_get_transcript_parts", "Get transcript parts"),
      read("fireflies_get_user", "Get user"),
      read("fireflies_get_usergroups", "Get usergroups"),
      read("fireflies_get_user_contacts", "Get user contacts"),
      read("fireflies_get_rule_executions", "Get rule executions"),
      read("fred_session_search", "Fred session search"),
      read("fred_session_events", "Fred session events"),
      read("fred_session_gather", "Fred session gather"),
      read("fred_session_attachments", "Fred session attachments"),
      write("fireflies_share_meeting", "Share meeting"),
      write("fireflies_revoke_meeting_access", "Revoke meeting access"),
      write("fireflies_update_meeting_title", "Update meeting title"),
      write("fireflies_update_meeting_privacy", "Update meeting privacy"),
      write("fireflies_move_meeting", "Move meeting"),
      write("fireflies_create_soundbite", "Create soundbite"),
      write("fireflies_create_upload_url", "Create upload url"),
      write("fireflies_confirm_upload", "Confirm upload"),
      write("fireflies_create_meeting_from_transcript", "Create meeting from transcript"),
      write("fireflies_add_transcript_part", "Add transcript part"),
      write("fred_session_create", "Fred session create"),
      write("fred_session_nest", "Fred session nest"),
      write("fred_session_interact", "Fred session interact"),
    ],
  }),
  http({
    id: "docusign",
    group: "files",
    name: "DocuSign",
    description:
      "Read envelopes and templates, and create, send and change envelopes and workflows, through DocuSign's hosted server. Signs in with the DocuSign integration key this install provides, or else one you create, which DocuSign must first allow through its MCP allowlisting form.",
    url: "https://mcp.docusign.com/mcp",
    transport: "streamable-http",
    headers: [],
    settings: [],
    // eSignature, and the Workflow Builder's two scopes (both advertised by its server). Agreement Manager's
    // actions also need `models_read`, which its server doesn't advertise, and CLM's `spring_read spring_write`,
    // full access to CLM for one action: those actions start turned off.
    oauth: { scopes: ["signature", "adm_store_unified_repo_read", "aow_manage"], params: {}, client: "docusign" },
    evidence: "https://developers.docusign.com/platform/mcp-server/mcp-tools",
    // Names from its docs, none marked read-only: every action asks, `createEnvelope` (a real signature request) above all.
    actions: [
      write("getEnvelope", "Get envelope"),
      write("getEnvelopes", "Get envelopes"),
      write("listRecipients", "List recipients"),
      write("getTemplates", "Get templates"),
      write("getUser", "Get user"),
      write("getUserInfo", "Get user info"),
      write("getAccount", "Get account"),
      write("getBrands", "Get brands"),
      write("getAllAgreements", "Get all agreements", { disabled: true }),
      write("getAgreementDetails", "Get agreement details", { disabled: true }),
      write("getAgreementsAggregationAnswers", "Get agreements aggregation answers", { disabled: true }),
      write("getWorkflowsList", "Get workflows list"),
      write("getWorkflowInstance", "Get workflow instance"),
      write("createEnvelope", "Create envelope"),
      write("createEnvelopeWithDocuments", "Create envelope with documents"),
      write("updateEnvelope", "Update envelope"),
      write("updateEnvelopeRecipients", "Update envelope recipients"),
      write("sendReminder", "Send reminder"),
      write("triggerWorkflow", "Trigger workflow"),
      write("cancelWorkflowInstance", "Cancel workflow instance"),
      write("startClmWorkflow", "Start clm workflow", { disabled: true }),
    ],
  }),
  {
    id: "fetch",
    group: "web",
    name: "Fetch",
    description: "Fetches a web page and returns it as Markdown. Runs on your machine through a runner.",
    kind: "runner",
    server: { command: "uvx", args: ["mcp-server-fetch"], env: [] },
  },
  {
    id: "browser",
    group: "web",
    name: "Browser",
    description:
      "Opens public HTTPS sites, and the app its agent runs in the same chat at http://localhost, in a headless Chromium on your runner, in a container cut off from your network and your runner's files. No sign-in. Nothing kept after the chat. Needs the container runner under gVisor.",
    kind: "runner",
    // `@playwright/mcp` 0.0.88, Microsoft's official image (amd64 and arm64), started as its own entrypoint does, with an in-memory profile.
    server: {
      command: "/usr/bin/tini",
      args: ["-s", "--", "node", "/app/cli.js", "--headless", "--browser", "chromium", "--no-sandbox", "--isolated"],
      env: [],
      sandbox: { image: "mcr.microsoft.com/playwright/mcp@sha256:e2b408bd18452f9fcdbdda0d00c8377c430aaa6525cdc647e06557e4ec240fd3" },
    },
    unasked: BROWSER_READS,
    // Nothing in its scratch folder to upload; running code on the server is no use to an agent that can evaluate in the page.
    disabled: ["browser_run_code_unsafe", "browser_file_upload"],
    pollable: [],
  },
  {
    id: "brave-search",
    group: "web",
    name: "Brave Search",
    description: "Web, news, image and local search with the Brave Search API. Runs on your machine through a runner.",
    kind: "runner",
    server: { command: "npx", args: ["-y", "@brave/brave-search-mcp-server"], env: ["BRAVE_API_KEY"] },
  },
  http({
    id: "gmail",
    group: "mail",
    name: "Gmail",
    description:
      "Search and read mail, and draft replies, through Google's hosted Gmail server, for Google Workspace accounts; if it doesn't take yours, use Gmail (on a runner). Signs in with the Google client your install provides, if any, or with your own Google Cloud OAuth client; its compose scope also allows sending, which asks by default.",
    url: GMAIL_URL,
    evidence: OPEN_LISTING,
    transport: "streamable-http",
    headers: [],
    settings: [],
    // Google lists every Gmail scope as supported: the sign-in asks for reading and composing only,
    // and for a refresh token (`access_type=offline`, which Google gives on consent).
    oauth: { scopes: GMAIL_SCOPES, params: { access_type: "offline", prompt: "consent" }, client: "google" },
    // Search, read and draft run. `gmail.compose` allows sending too: send actions aren't declared
    // here, so they ask, as do labels and trash.
    actions: [
      read("search_threads", "Search threads", { pollable: true }),
      read("get_thread", "Get a thread"),
      read("get_message", "Get a message"),
      read("list_drafts", "List drafts"),
      read("get_draft", "Get a draft"),
      read("list_labels", "List labels"),
      write("create_draft", "Create a draft", { ask: false }),
    ],
    // A new thread is an item: a reply in a thread already seen starts no Job.
    poll: {
      action: "search_threads",
      arguments: { query: "in:inbox after:{{lastPollEpoch}}", pageSize: 50 },
      itemsPath: "threads",
      idPath: "id",
      continuation: { path: "nextPageToken", argument: "pageToken" },
    },
    docs: "docs/services/gmail.md",
  }),
  http({
    id: "microsoft-mail",
    group: "mail",
    name: "Microsoft mail",
    description:
      "Search and read mail and its attachments, for Outlook.com and Microsoft 365 accounts, through Microsoft Graph, called by Dispand itself. Drafts and sends too; sending asks by default. Signs in with the Microsoft client your install provides, if any, or with your own Microsoft Entra app.",
    url: GRAPH_URL,
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["Mail.ReadWrite", "Mail.Send", "offline_access", "User.Read"], params: { prompt: "select_account" }, client: "microsoft" },
    inProcess: true,
    actions: [
      read("search_messages", "Search messages, newest first", { pollable: true }),
      read("get_message", "Get a message"),
      read("get_attachment", "Get an attachment"),
      write("create_draft", "Create a draft", { ask: false }),
      write("send_message", "Send a message"),
    ],
    // A new message is an item, a reply included.
    poll: {
      action: "search_messages",
      arguments: { since: "{{lastPoll}}" },
      itemsPath: "messages",
      idPath: "id",
      continuation: { path: "next", argument: "pageToken" },
    },
    docs: "docs/services/microsoft.md",
  }),
  http({
    id: "microsoft-calendar",
    group: "mail",
    name: "Microsoft calendar",
    description:
      "List calendars and events, read an event and find free time, for Outlook.com and Microsoft 365 accounts, through Microsoft Graph, called by Dispand itself. Creates, changes and deletes events and answers invitations too; each of those asks by default. Signs in with the Microsoft client your install provides, if any, or with your own Microsoft Entra app.",
    url: GRAPH_URL,
    transport: "streamable-http",
    headers: [],
    settings: [],
    oauth: { scopes: ["Calendars.ReadWrite", "offline_access"], params: { prompt: "select_account" }, client: "microsoft" },
    inProcess: true,
    actions: [
      read("list_calendars", "List calendars"),
      read("list_events", "List events in a time range"),
      read("get_event", "Get an event"),
      read("find_free_time", "Find free time"),
      write("create_event", "Create an event"),
      write("update_event", "Change an event"),
      write("delete_event", "Delete an event"),
      write("respond_to_event", "Answer an invitation"),
    ],
    // No poll preset: Graph's change feed is a delta token, not a time, and an event's id changes when it moves.
    docs: "docs/services/microsoft.md",
  }),
  http({
    id: "imap",
    group: "mail",
    name: "Mail (IMAP)",
    description:
      "Search, read and draft mail in a mailbox by IMAP, and send it unless the install turns sending off, signed in with an app password: iCloud, Yahoo, Fastmail, GMX, Orange, Free, your company's server and others. Dispand connects to it itself. Agents in this workspace can read the mailbox you connect and save drafts in it.",
    // Each tool's own address is built from its settings (`mail/address.ts`); this is only its scheme.
    url: MAIL_SCHEME,
    inProcess: true,
    transport: "streamable-http",
    headers: [],
    settings: [
      { key: "address", label: "Email address", help: "The mailbox's address. Dispand fills in the servers of the providers it knows." },
      { key: "password", label: "App password", help: "An app password from your provider, not your usual password." },
    ],
    actions: [
      read("search_messages", "Search messages", { pollable: true }),
      read("get_message", "Read a message"),
      read("get_attachment", "Read an attachment"),
      write("create_draft", "Create a draft", { ask: false }),
      write("send_message", "Send a message"),
    ],
    // A new message is an item, by its `<UIDVALIDITY>:<UID>`; a poll reads the day of its last run and keeps what came since.
    poll: {
      action: "search_messages",
      arguments: { since: "{{lastPoll}}" },
      itemsPath: "messages",
      idPath: "id",
      continuation: { path: "next", argument: "cursor" },
    },
    docs: "docs/services/imap.md",
  }),
  {
    id: "gmail-runner",
    group: "mail",
    name: "Gmail (on a runner)",
    description:
      "Search and read mail, and draft replies, for any Google account (personal Gmail included), through an open-source Gmail server on your machine, signed in with your own Google Cloud OAuth client. Its polls read at most 50 new threads each.",
    kind: "runner",
    server: { command: "npx", args: ["-y", "@artymclabin/gmail-mcp@1.2.3"], env: [] },
    // Search, read and draft run; sending, deleting drafts and saving files on the machine ask.
    unasked: ["search_emails", "read_email", "get_thread", "list_inbox_threads", "get_inbox_with_threads", "list_email_labels", "draft_email"],
    pollable: ["list_inbox_threads"],
    // A new thread is an item: a reply in a thread already seen starts no Job. No continuation:
    // the server returns the newest threads without a next page, so a poll reads at most the 50
    // newest since the last one, and older ones past that never start a Job (docs/services/gmail.md).
    poll: { action: "list_inbox_threads", arguments: { query: "in:inbox after:{{lastPollEpoch}}", maxResults: 50 }, itemsPath: "threads", idPath: "threadId" },
    docs: "docs/services/gmail.md",
  },
  {
    id: "microsoft-365",
    group: "mail",
    name: "Microsoft 365 mail",
    description:
      "Search and read Outlook mail and its attachments, and draft replies, through a Microsoft Graph server on your machine, signed in with Microsoft's device code. Mail only: no calendar, files or Teams.",
    kind: "runner",
    server: { command: "npx", args: ["-y", "@softeria/ms-365-mcp-server@0.175.0", "--enabled-tools", `^(${MICROSOFT_MAIL_TOOLS.join("|")})$`], env: [] },
    // Search, read and reply drafts run; saving an attachment and the server's sign-in actions ask.
    unasked: MICROSOFT_MAIL_TOOLS.filter((name) => name !== "get-mail-attachment-content"),
    pollable: ["list-mail-folder-messages"],
    // The inbox only, so the agent's own drafts and sent replies are never items. Graph pages
    // through one query with its next link; `{{lastPoll}}` moves once a walk is over.
    poll: {
      action: "list-mail-folder-messages",
      arguments: {
        mailFolderId: "inbox",
        filter: "receivedDateTime ge {{lastPoll}}",
        orderby: "receivedDateTime asc",
        top: 25,
        select: "id,conversationId,subject,from,toRecipients,receivedDateTime,bodyPreview,hasAttachments",
        fetchAllPages: false,
      },
      itemsPath: "value",
      idPath: "id",
      continuation: { path: "@odata.nextLink", argument: "skiptoken" },
    },
    docs: "docs/services/microsoft-365.md",
  },
];

/** The catalog entry a tool was installed from, if it is still in the catalog. */
export const catalogEntry = (catalogId: string | null | undefined) => (catalogId ? CATALOG.find((e) => e.id === catalogId) : undefined);

/**
 * Which of the install's provided clients a tool's sign-in is offered: its catalog entry's class,
 * when it is a `ProvidedClass` and the tool is at the entry's address exactly; a custom
 * tool, or one moved elsewhere, none.
 */
export function providedClass(tool: { catalogId?: string | null; url: string | null }): ProvidedClass | undefined {
  const entry = catalogEntry(tool.catalogId);
  if (entry?.kind !== "http" || tool.url !== entry.url) return undefined;
  const client = entry.oauth?.client;
  return client === "registers" || client === "own" ? undefined : client;
}

/** Workspace-wide defaults declared by a catalog entry, including its action flags. */
export function defaultDisabled(entry: { disabled?: string[]; actions?: { name: string; disabled?: true }[] }): string[] {
  return [...new Set([...(entry.disabled ?? []), ...(entry.actions ?? []).flatMap((a) => (a.disabled ? [a.name] : []))])];
}

/** The enabled catalog/discovered actions of a tool, before any caller offers them. */
export function enabledActions<T extends { name: string }>(tool: { actions: T[]; disabled?: string[] }): T[] {
  return tool.actions.filter((a) => !tool.disabled?.includes(a.name));
}

/**
 * The actions that run unasked when a person gives the tool to an agent: for a tool from the
 * catalog, its entry's choice alone (an action the entry doesn't name asks, whatever its server
 * says); for any other tool, the ones its server calls read-only. Read only then: later, neither
 * changes anything by itself.
 */
export function defaultUnasked(tool: {
  catalogId: string | null;
  actions: { name: string; readOnly?: boolean }[];
  disabled?: string[];
  refreshedAt?: Date | null;
}): string[] {
  const entry = catalogEntry(tool.catalogId);
  // A runner's tool is chosen before its first listing: the entry's names until then, those it lists afterwards.
  if (entry?.kind === "runner")
    return (entry.unasked ?? []).filter((name) => !tool.disabled?.includes(name) && (!tool.refreshedAt || tool.actions.some((a) => a.name === name)));
  return enabledActions(tool).flatMap((a) => ((entry ? (entry.unasked ?? []).includes(a.name) : a.readOnly === true) ? [a.name] : []));
}

/** Entries whose name or description contains `query`, ignoring case; all of them without one. */
export function searchCatalog(query?: string): CatalogEntry[] {
  const q = query?.trim().toLowerCase();
  if (!q) return [...CATALOG];
  return CATALOG.filter((e) => e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q));
}

/** An HTTP entry's headers filled from `settings`. Throws naming the first setting left empty. */
export function fillHeaders(entry: HttpEntry, settings: Record<string, string>): Record<string, string> {
  for (const s of entry.settings) {
    if (!settings[s.key]?.trim()) throw new MissingSetting(s.label);
  }
  return Object.fromEntries(entry.headers.map((h) => [h.name, h.template.replace(/\{(\w+)\}/g, (_, key: string) => settings[key]!.trim())]));
}

export class MissingSetting extends Error {
  override name = "MissingSetting";
  constructor(readonly label: string) {
    super(`${label} is required`);
  }
}

/**
 * What to add under `mcpServers` in the runner's `config.json` for a runner entry. Values are
 * placeholders: keys stay on the owner's machine and never reach Dispand.
 */
export function runnerSnippet(entry: Extract<CatalogEntry, { kind: "runner" }>): string {
  const { command, args, env, sandbox } = entry.server;
  const server = {
    command,
    args,
    ...(env.length ? { env: Object.fromEntries(env.map((name) => [name, "<your key>"])) } : {}),
    ...(sandbox ? { sandbox } : {}),
  };
  return JSON.stringify({ [entry.id]: server }, null, 2);
}

/** An HTTP entry's actions as a tool lists them, until its first listing replaces them. */
export const declaredActions = (entry: HttpEntry): ToolAction[] =>
  entry.actions.map((a) => ({ name: a.name, description: a.description, inputSchema: { type: "object" }, ...(a.readOnly ? { readOnly: true as const } : {}) }));

/** Whether the install provides a client for a tool's sign-in. */
export type ProvidesClient = Pick<ToolConnector, "providesClient">;

/** A person's own sign-in on a tool of private accounts; null: none made. */
export type Mine = { oauthStatus: string } | null;

/**
 * Where an OAuth tool's sign-in stands. For the workspace, one of private accounts is set up once its client is in place,
 * whoever is connected; with `mine`, as that person finds it, it is then where their own sign-in stands. A catalog entry whose vendor registers no client
 * itself (`CatalogClient`) waits for one entered, or the install's; any other server may register one, so none is waited for.
 */
export function oauthStatusOf(
  row: { oauthStatus: string | null; signInMode?: string; url?: string | null; catalogId: string | null; oauthClientId?: string | null },
  tools: ProvidesClient,
  mine?: Mine,
): "authorize" | "connected" | "reauthorize" {
  // `reauthorize`: its address holds a secret, so nobody can sign in until a manager gives it another.
  if (row.signInMode !== "private" || row.oauthStatus === "reauthorize") return (row.oauthStatus as "connected" | "reauthorize" | null) ?? "authorize";
  const tool = { catalogId: row.catalogId, url: row.url ?? null };
  const entry = catalogEntry(tool.catalogId);
  const registers = entry?.kind !== "http" || entry.url !== tool.url || (entry.oauth?.client ?? "registers") === "registers";
  if (!row.oauthClientId && !registers && !tools.providesClient?.(tool)) return "authorize";
  return mine === undefined ? "connected" : ((mine?.oauthStatus as "authorize" | "connected" | "reauthorize" | undefined) ?? "authorize");
}

/** A person's own sign-in, as `oauthStatusOf` reads it: none asked about (`undefined`) counts as connected. */
const ownConnected = (mine: Mine | undefined) => mine === undefined || mine?.oauthStatus === "connected";

/**
 * Whether a tool waits for its owner to sign in: an HTTP catalog entry with settings whose
 * headers aren't filled, or an OAuth tool not connected (or to re-authorize; `oauthStatusOf`). `none` for a tool
 * that needs no sign-in of Dispand's (an open server, a runner's own). `mine`: as `oauthStatusOf`.
 */
export function signInOf(
  row: Parameters<typeof oauthStatusOf>[0] & {
    kind: string;
    auth: string | null;
    headersSealed: Record<string, unknown>;
    pluginId?: string | null;
    actionsError?: string | null;
  },
  tools: ProvidesClient = {},
  mine?: Mine,
): "needed" | "connected" | "none" {
  if (row.kind !== "http") return "none";
  if (row.auth === "oauth") return oauthStatusOf(row, tools, mine) === "connected" ? "connected" : "needed";
  // A tool of private mailboxes: each person's own, as an OAuth one's (`tools/store.ts` `sealMailbox`).
  if (row.signInMode === "private") return ownConnected(mine) ? "connected" : "needed";
  const entry = catalogEntry(row.catalogId);
  if (entry?.kind === "http" && entry.settings.length > 0) {
    // Every header a setting fills is there: a fixed one (GitHub's toolsets) carries no credential.
    const sealed = new Set(Object.keys(row.headersSealed).map((name) => name.toLowerCase()));
    const filled = entry.headers.filter((h) => /\{[^}]+\}/.test(h.template));
    const set = filled.length > 0 ? filled.every((h) => sealed.has(h.name.toLowerCase())) : sealed.size > 0;
    return set ? "connected" : "needed";
  }
  if (row.auth === "headers") return "connected";
  // A plugin's server starts without credentials: one that refuses to list without them needs its headers.
  return row.pluginId && refusedListing(row.actionsError ?? null) ? "needed" : "none";
}
