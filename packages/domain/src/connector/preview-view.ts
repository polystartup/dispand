import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { ProposalItem } from "../db/schema.ts";
import { type ConsequenceKind, consequencesOf } from "../platform/proposals.ts";
import type { SetupDraft } from "../plugins/setup-draft.ts";
import { catalogEntry } from "../tools/catalog.ts";

// The setup preview view (`ui://dispand/setup-preview`), an MCP Apps resource hosts show beside
// `setup_preview`'s answer. One static page: no outside domain, every string set as text, and it
// renders only what the tool's result carries, built here from the checked draft. It opens no
// channel to the model: it never calls a tool, updates the model's context or sends a message.

export const PREVIEW_VIEW_URI = "ui://dispand/setup-preview";

/** The origin Claude gives an MCP server's views: from the URL a person adds, `<origin>/mcp`. */
export const claudeViewDomain = (mcpUrl: string) => `${createHash("sha256").update(mcpUrl).digest("hex").slice(0, 32)}.claudemcpcontent.com`;

/** The consequence classes as the approval card titles them. */
export const CONSEQUENCES: Record<ConsequenceKind | "unclassified", string> = {
  access: "Who gains access",
  instructions: "Who follows third-party instructions",
  information: "Who receives information",
  running: "What starts running, and when",
  costs: "What costs change",
  loss: "What will be lost",
  unclassified: "Other change",
};

/** What the view shows, all of it text. */
export type SetupView = {
  business: string;
  tables: { name: string; fields: string[]; canStartJobs: boolean }[];
  agents: { name: string; runs: string; tables: string; tools: string[] }[];
  triggers: string[];
  consequences: { title: string; subjects: string[] }[];
  needs: string[];
  /** Copy for Stem: the draft in a prompt asking Stem to deploy it. */
  prompt: string;
  /** How to deploy: the install's connect page. */
  connectUrl: string;
};

const hostOf = (url: string) => URL.parse(url)?.host ?? url;
const catalogName = (id: string) => catalogEntry(id)?.name ?? id;
const RUNS = { cli: "Runs on your computer through Claude Code or Codex", cloud: "Needs an AI model" };

/** The prompt Copy for Stem copies: Stem deploys a pasted draft with the setup tool. */
export const stemPrompt = (draft: SetupDraft) =>
  `Deploy this ${draft.business} setup in this workspace, under the business name "${draft.business}". The draft, as JSON:\n\n${JSON.stringify(draft)}`;

/** What an item makes, by name: its own, or for an item about another, that one's. */
function subjectOf(items: ProposalItem[], index: number): string {
  const input = (items[index]!.input ?? {}) as Record<string, unknown>;
  if (typeof input.name === "string") return input.name;
  if (typeof input.catalogId === "string") return catalogName(input.catalogId);
  const ref = input.id as { $item?: unknown } | undefined;
  return typeof ref?.$item === "number" ? subjectOf(items, ref.$item) : items[index]!.tool;
}

/** The view's content for a checked draft and the items it maps to. */
export function setupView(draft: SetupDraft, items: ProposalItem[], connectUrl: string): SetupView {
  const toolLabel = (name: string) => {
    if (name.startsWith("catalog:")) return catalogName(name.slice("catalog:".length));
    const byUrl = draft.tools.find((t) => t.name.toLowerCase() === name.toLowerCase());
    return byUrl ? `${hostOf(byUrl.url)}: an outside service` : name;
  };
  const triggerLine = (t: SetupDraft["triggers"][number]) => {
    const starts = `${t.name} starts ${t.agent}`;
    const c = t.config;
    if (c.kind === "schedule") return `${starts} on the schedule “${c.cron}” (${c.timezone}).`;
    if (c.kind === "primitive")
      return `${starts} when a ${c.table} row is ${c.operations.join(" or ")}${c.fields && c.operations.includes("updated") ? `; an update counts only when it changes ${c.fields.join(", ")}` : ""}.`;
    if (c.kind === "poll") return `${starts} when ${c.catalog === undefined ? "its tool" : catalogName(c.catalog)} has something new.`;
    if (c.kind === "manual") return `${starts} when someone asks for it.`;
    return `${starts}.`;
  };
  const kinds = consequencesOf(items);
  const consequences = (Object.keys(CONSEQUENCES) as (keyof typeof CONSEQUENCES)[]).flatMap((kind) => {
    const subjects = [...new Set(kinds.filter((c) => c.kind === kind).map((c) => subjectOf(items, c.item)))];
    return subjects.length ? [{ title: CONSEQUENCES[kind], subjects }] : [];
  });
  const named = (agents: SetupDraft["agents"]) => agents.map((a) => a.name).join(", ");
  const cli = draft.agents.filter((a) => a.harness === "cli");
  const cloud = draft.agents.filter((a) => a.harness !== "cli");
  const catalogTools = [
    ...new Set(
      [
        ...draft.agents.flatMap((a) => a.tools),
        ...draft.triggers.flatMap((t) => (t.config.kind === "poll" && t.config.catalog ? [`catalog:${t.config.catalog}`] : [])),
      ]
        .filter((n) => n.startsWith("catalog:"))
        .map((n) => catalogName(n.slice("catalog:".length))),
    ),
  ];
  const needs = [
    "A Dispand workspace: hosted, or your own install.",
    ...(cloud.length ? [`An AI model for ${named(cloud)}.`] : []),
    ...(cli.length ? [`Claude Code or Codex on a computer with Dispand's runner, for ${named(cli)}.`] : []),
    ...catalogTools.map((name) => `Your ${name} account.`),
    ...[...new Set(draft.tools.map((t) => hostOf(t.url)))].map((host) => `Access to ${host}.`),
  ];
  return {
    business: draft.business,
    tables: draft.tables.map((t) => ({ name: t.name, fields: ["Name", ...t.fields.map((f) => f.name)], canStartJobs: !!t.primitive })),
    agents: draft.agents.map((a) => ({
      name: a.name,
      runs: RUNS[a.harness ?? "cloud"],
      tables: Array.isArray(a.tables) ? a.tables.join(", ") : "all tables",
      tools: a.tools.map(toolLabel),
    })),
    triggers: draft.triggers.map(triggerLine),
    consequences,
    needs,
    prompt: stemPrompt(draft),
    connectUrl,
  };
}

const require = createRequire(import.meta.url);

/**
 * The MCP Apps client as one inline script: the package's bundle, its closing `export` turned into
 * the two names the view uses, since a view with no resource domain can't load a module.
 */
function appScript(): string {
  const bundle = readFileSync(require.resolve("@modelcontextprotocol/ext-apps/app-with-deps"), "utf8");
  const [, list] = /export\s*\{([^}]*)\};?\s*$/.exec(bundle) ?? [];
  if (!list) throw new Error("The MCP Apps bundle no longer ends with its export list");
  const local = (name: string) =>
    list
      .split(",")
      .map((e) => e.trim().split(/\s+as\s+/))
      .find(([, as]) => as === name)?.[0];
  return `${bundle.replace(/export\s*\{[^}]*\};?\s*$/, "")}\nconst App=${local("App")},PostMessageTransport=${local("PostMessageTransport")};\n`;
}

let html: string | undefined;

/** The view's page: the template with the client and the view's own script inline. */
export function previewViewHtml(): string {
  html ??= (() => {
    const read = (name: string) => readFileSync(new URL(`./view/${name}`, import.meta.url), "utf8");
    // A function replacement: `$` in the scripts stays as written.
    return read("setup-preview.html").replace("<!-- script -->", () => `<script type="module">\n${appScript()}${read("setup-preview.js")}</script>`);
  })();
  return html;
}
