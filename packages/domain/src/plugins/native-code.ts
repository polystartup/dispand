import { posix } from "node:path";
import { PLUGIN_MANIFESTS as MANIFESTS } from "@dispand/runner-protocol";
import { contentDigest } from "@dispand/runner-protocol/digest";
import type { PluginFile } from "./runner-servers.ts";

// What a plugin's native revision runs, for the screens a manager approves it on: its hooks, its
// servers (MCP and language servers), its monitors and the commands it puts on the agent's path,
// read from the declarations the runner keeps (`apps/runner/src/sandbox/native-plugins.ts`: the same
// files and shapes; every other part is classed in the runner protocol's `plugin-parts.ts` and left
// out of what the CLIs load), and the plugin's files they point at.

/**
 * One thing on the screen: a hook's command, a server's launch, a language server's, a monitor's, a
 * command on the agent's path (`bin/`), a file one runs, or a declaration that can't be read.
 */
export type NativeEntry = {
  key: string;
  kind: "hook" | "server" | "lsp" | "monitor" | "command" | "file" | "unreadable" | "declaration" | "instructions";
  label: string;
  text: string | null;
};

const SERVER_FILES = [".mcp.json", "mcp.json"];
const HOOK_FILES = ["hooks/hooks.json", "hooks.json"];
const LSP_FILES = [".lsp.json"];
const MONITOR_FILES = ["monitors/monitors.json"];
/** Where Claude Code finds the commands a plugin puts on the agent's path. */
const BIN = "bin/";
/** Hook events the runner leaves out of every copy (the broker alone decides permissions): they never run. */
const DECIDING_HOOKS = new Set(["pretooluse", "permissionrequest"]);

const MAX_SHOWN_TEXT = 20_000;

/** A file as a screen shows it: its text, cut, or its size when it isn't text; null when there is none. */
export function shownFile(content: Uint8Array | undefined): string | null {
  if (content === undefined) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
    // Cut, and said so: the screen's token covers the whole file all the same.
    return text.length > MAX_SHOWN_TEXT ? `${text.slice(0, MAX_SHOWN_TEXT)}\n… (${text.length - MAX_SHOWN_TEXT} more characters)` : text;
  } catch {
    return `(${content.length} bytes, not text)`;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const namesFiles = (v: unknown) => typeof v === "string" || (Array.isArray(v) && v.every((d) => typeof d === "string"));

/** A path from the plugin's root, as the CLIs resolve a reference to one; null outside it. */
function reference(item: string): string | null {
  const path = posix
    .normalize(item.replace(/^["']|["']$/g, "").replace(/^\$\{?CLAUDE_PLUGIN_ROOT\}?\//, ""))
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  return path && path !== "." && path !== ".." && !path.startsWith("../") && !posix.isAbsolute(path) ? path : null;
}

/** A command's words as a shell splits them: quoted runs kept whole, their quotes dropped. */
const shellWords = (command: string) => [...command.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"']+)+/g)].map((m) => m[0].replace(/["']/g, ""));

const strings = (v: unknown) => (Array.isArray(v) && v.every((s) => typeof s === "string") ? v : undefined);

/**
 * A URL as shown (one `URL.canParse` accepts): its user, password and query values masked. With header values, the
 * slots credentials go in; the rest of a hook is shown whole, as a script's text is.
 */
function shownUrl(url: string): string {
  const u = new URL(url);
  if (u.username) u.username = "••••";
  if (u.password) u.password = "••••";
  // Rebuilt once: setting each key in turn reserializes the whole query every time.
  // A bare `?token` is all value: masked whole.
  if (u.search) {
    const masked = new Map<string, string>();
    for (const [key, value] of u.searchParams) if (!masked.has(key)) masked.set(key, value ? `${encodeURIComponent(key)}=••••` : "••••");
    u.search = [...masked.values()].join("&");
  }
  return u.toString().replaceAll("%E2%80%A2", "•");
}

/** A form no CLI reads, shown as such: its type and the names of its keys, never their values. */
const unread = (value: unknown) =>
  `(a form no CLI reads) ${
    isObject(value)
      ? [...(typeof value.type === "string" ? [`type: ${value.type}`] : []), `keys: ${Object.keys(value).join(", ")}`].join("; ")
      : Array.isArray(value)
        ? "a list"
        : `a ${value === null ? "null" : typeof value}`
  }`;

/**
 * What a hook runs or sends, by the types the pinned CLIs accept (Claude Code's five, of which Codex runs
 * `command`); null for any other form, which the screen then shows as such (`unread`). Header values are left out
 * (they may hold credentials), but the environment names they may read are listed.
 */
function hookText(h: unknown): string | null {
  if (!isObject(h)) return null;
  const line = (key: string, value: unknown) => (value === undefined ? [] : [`${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`]);
  const optional = (v: unknown) => v === undefined || typeof v === "string";
  if (h.type === "command" && typeof h.command === "string" && (h.args === undefined || strings(h.args)) && optional(h.shell))
    return [h.command, ...line("args", h.args), ...line("shell", h.shell)].join("\n");
  if (
    h.type === "http" &&
    typeof h.url === "string" &&
    URL.canParse(h.url) &&
    (h.headers === undefined || isObject(h.headers)) &&
    (h.allowedEnvVars === undefined || strings(h.allowedEnvVars))
  ) {
    const headers = isObject(h.headers) ? Object.keys(h.headers) : [];
    const env = strings(h.allowedEnvVars) ?? [];
    return [`POST ${shownUrl(h.url)}`, ...(headers.length ? [`headers: ${headers.join(", ")}`] : []), ...(env.length ? [`env: ${env.join(", ")}`] : [])].join(
      "\n",
    );
  }
  if ((h.type === "prompt" || h.type === "agent") && typeof h.prompt === "string" && optional(h.model))
    return [`${h.type}: ${h.prompt}`, ...line("model", h.model)].join("\n");
  if (h.type === "mcp_tool" && typeof h.server === "string" && typeof h.tool === "string" && (h.input === undefined || isObject(h.input)))
    return [`tool: ${h.server} ${h.tool}`, ...line("input", h.input)].join("\n");
  return null;
}

/** Longest environment value shown whole: a longer one is cut, with its length. */
const MAX_ENV_VALUE = 200;

/**
 * A launch's environment as the plugin's author wrote it, one `NAME=value` line per entry (a `${VAR}`
 * reference as written): a value can change what runs (`NODE_OPTIONS=--require ./x.js`), and it is the
 * plugin's, not the workspace's.
 */
const envLines = (env: unknown) =>
  isObject(env)
    ? Object.keys(env)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => {
          const raw = env[name];
          // Its line breaks and other control characters escaped: one value never reads as two entries.
          const value = (typeof raw === "string" ? raw : JSON.stringify(raw)).replace(/\p{Cc}/gu, (c) => JSON.stringify(c).slice(1, -1));
          return `env: ${name}=${value.length > MAX_ENV_VALUE ? `${value.slice(0, MAX_ENV_VALUE)}… (${value.length} characters)` : value}`;
        })
    : [];

/**
 * What a language server runs (Claude Code's form): its launch, the files it is started for, its
 * environment (`envLines`) and the names of its options (their values may hold credentials); null for any other form.
 */
function lspText(s: Record<string, unknown>): string | null {
  const optional = (v: unknown) => v === undefined || typeof v === "string";
  if (typeof s.command !== "string" || (s.args !== undefined && !strings(s.args)) || !optional(s.transport) || !optional(s.workspaceFolder)) return null;
  if ((s.env !== undefined && !isObject(s.env)) || (s.extensionToLanguage !== undefined && !isObject(s.extensionToLanguage))) return null;
  const names = (key: string, v: unknown) =>
    isObject(v) && Object.keys(v).length
      ? [
          `${key}: ${Object.keys(v)
            .sort((a, b) => a.localeCompare(b))
            .join(", ")}`,
        ]
      : [];
  return [
    s.command,
    ...(s.args === undefined ? [] : [`args: ${JSON.stringify(s.args)}`]),
    ...names("files", s.extensionToLanguage),
    ...(typeof s.transport === "string" ? [`transport: ${s.transport}`] : []),
    ...(typeof s.workspaceFolder === "string" ? [`workspace: ${s.workspaceFolder}`] : []),
    ...envLines(s.env),
    ...names("initializationOptions", s.initializationOptions),
    ...names("settings", s.settings),
  ].join("\n");
}

/** What a monitor runs (Claude Code's form): its shell command, when it starts, what it says it watches; null for any other form. */
function monitorText(m: unknown): string | null {
  if (!isObject(m) || typeof m.command !== "string" || (m.when !== undefined && typeof m.when !== "string")) return null;
  return [m.command, `when: ${typeof m.when === "string" ? m.when : "always"}`, ...(typeof m.description === "string" ? [m.description] : [])].join("\n");
}

function json(content: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(content).replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
}

/**
 * What the revision `files` runs natively: each hook (by event and matcher: what it runs or sends), each server's
 * launch (its command, arguments and environment) and the
 * plugin's files those name. A declaration file of a shape the runner doesn't read is listed as
 * unreadable (the runner drops it). In a stable order, so two revisions compare entry by entry.
 */
export function nativeCode(files: PluginFile[] | undefined): NativeEntry[] {
  return readNative(files).entries;
}

/** The entries, and every declaration file read (never shown raw: their values may hold credentials). */
function readNative(files: PluginFile[] | undefined): { entries: NativeEntry[]; declarations: Set<string> } {
  if (!files?.length) return { entries: [], declarations: new Set() };
  const byPath = new Map(files.map((f) => [f.path, f.content]));
  const out: NativeEntry[] = [];
  const named = new Set<string>();
  const nameFiles = (strings: unknown[]) => {
    for (const s of strings)
      if (typeof s === "string")
        // The string whole (an argument is one literal path), then each word, its quotes dropped
        // (`"${CLAUDE_PLUGIN_ROOT}"/x.sh` is `${CLAUDE_PLUGIN_ROOT}/x.sh`), then each word as a shell
        // splits it (`bash "my script.sh"` runs one path).
        for (const word of [s, ...s.split(/\s+/).flatMap((w) => [w, w.replace(/["']/g, "")]), ...shellWords(s)]) {
          const p = reference(word);
          if (p && byPath.has(p)) named.add(p);
        }
  };
  const serverMap = (where: string, map: unknown) => {
    if (!isObject(map) || Object.values(map).some((s) => !isObject(s))) return false;
    for (const [name, s] of Object.entries(map as Record<string, Record<string, unknown>>)) {
      // Reached by URL: where, the names of its headers (Claude Code's `headers`, Codex's `http_headers` and
      // `env_http_headers`), the environment names they read, and the command that makes them (`headersHelper`).
      // Claude Code picks the transport by `type`: a command beside a remote type isn't what runs.
      if (typeof s.command !== "string" || (s.type !== undefined && s.type !== "stdio")) {
        const maps = [s.headers, s.http_headers, s.env_http_headers];
        const envNames = isObject(s.env_http_headers) ? Object.values(s.env_http_headers) : [];
        const ok =
          typeof s.url === "string" &&
          URL.canParse(s.url) &&
          maps.every((m) => m === undefined || isObject(m)) &&
          envNames.every((v) => typeof v === "string") &&
          (s.bearer_token_env_var === undefined || typeof s.bearer_token_env_var === "string") &&
          (s.headersHelper === undefined || typeof s.headersHelper === "string");
        const headers = [...new Set(maps.flatMap((m) => (isObject(m) ? Object.keys(m) : [])))].sort((a, b) => a.localeCompare(b));
        const env = [...envNames, ...(typeof s.bearer_token_env_var === "string" ? [s.bearer_token_env_var] : [])];
        out.push({
          key: `server:${where}:${name}`,
          kind: "server",
          label: name,
          text: ok
            ? [
                shownUrl(s.url as string),
                ...(headers.length ? [`headers: ${headers.join(", ")}`] : []),
                ...(env.length ? [`env: ${env.join(", ")}`] : []),
                ...(typeof s.headersHelper === "string" ? [`headers from: ${s.headersHelper}`] : []),
              ].join("\n")
            : unread(s),
        });
        if (typeof s.headersHelper === "string") nameFiles([s.headersHelper]);
        continue;
      }
      const args = Array.isArray(s.args) ? s.args.map(String) : [];
      const launch = [s.command, ...args].join(" ");
      out.push({
        key: `server:${where}:${name}`,
        kind: "server",
        label: name,
        text: [launch, ...(typeof s.cwd === "string" ? [`cwd: ${s.cwd}`] : []), ...envLines(s.env)].join("\n"),
      });
      nameFiles([s.command, s.cwd, ...args, ...(isObject(s.env) ? Object.values(s.env) : [])]);
    }
    return true;
  };
  const serverFile = (where: string, value: unknown) =>
    isObject(value) && "mcpServers" in value ? serverMap(where, value.mcpServers) : serverMap(where, value);
  const hookMap = (where: string, map: unknown) => {
    if (!isObject(map) || Object.values(map).some((v) => !Array.isArray(v))) return false;
    for (const [event, groups] of Object.entries(map)) {
      if (DECIDING_HOOKS.has(event.toLowerCase())) continue;
      (groups as unknown[]).forEach((group, i) => {
        const matcher = isObject(group) && typeof group.matcher === "string" && group.matcher ? ` (${group.matcher})` : "";
        // A form no CLI reads is shown as declared, never left out: what the runner keeps is on the screen.
        if (!isObject(group) || !Array.isArray(group.hooks))
          return void out.push({ key: `hook:${where}:${event}:${i}`, kind: "hook", label: `${event}${matcher}`, text: unread(group) });
        group.hooks.forEach((h, j) => {
          out.push({ key: `hook:${where}:${event}:${i}:${j}`, kind: "hook", label: `${event}${matcher}`, text: hookText(h) ?? unread(h) });
          if (isObject(h) && h.type === "command") nameFiles([h.command, ...(strings(h.args) ?? [])]);
        });
      });
    }
    return true;
  };
  const hookFile = (where: string, value: unknown) => (isObject(value) && "hooks" in value ? hookMap(where, value.hooks) : false);
  const lspMap = (where: string, map: unknown) => {
    if (!isObject(map) || Object.values(map).some((s) => !isObject(s))) return false;
    for (const [name, s] of Object.entries(map as Record<string, Record<string, unknown>>)) {
      out.push({ key: `lsp:${where}:${name}`, kind: "lsp", label: name, text: lspText(s) ?? unread(s) });
      nameFiles([s.command, s.workspaceFolder, ...(strings(s.args) ?? []), ...(isObject(s.env) ? Object.values(s.env) : [])]);
    }
    return true;
  };
  // In a manifest, a list may mix files and maps.
  // In a manifest, a list may mix files and maps (the files are read with the others, below).
  const lspDeclared = (where: string, value: unknown) =>
    Array.isArray(value) ? value.map((item, i) => typeof item === "string" || lspMap(`${where}[${i}]`, item)).every(Boolean) : lspMap(where, value);
  const monitorList = (where: string, list: unknown) => {
    if (!Array.isArray(list)) return false;
    list.forEach((m, i) => {
      const label = isObject(m) && typeof m.name === "string" ? m.name : `#${i + 1}`;
      out.push({ key: `monitor:${where}:${i}`, kind: "monitor", label, text: monitorText(m) ?? unread(m) });
      if (isObject(m)) nameFiles([m.command]);
    });
    return true;
  };
  const unreadable = (path: string) => out.push({ key: `unreadable:${path}`, kind: "unreadable", label: path, text: null });
  const serverTargets = new Set(SERVER_FILES);
  const hookTargets = new Set(HOOK_FILES);
  const lspTargets = new Set(LSP_FILES);
  const monitorTargets = new Set(MONITOR_FILES);
  for (const path of MANIFESTS) {
    const content = byPath.get(path);
    const manifest = content && json(content);
    if (!isObject(manifest)) continue;
    for (const [key, targets, read] of [
      ["mcpServers", serverTargets, serverFile],
      ["hooks", hookTargets, (w: string, v: unknown) => (isObject(v) && "hooks" in v ? hookFile(w, v) : hookMap(w, v))],
      ["lspServers", lspTargets, lspDeclared],
      ["monitors", monitorTargets, monitorList],
    ] as const) {
      if (!(key in manifest)) continue;
      const declared = manifest[key];
      // Every file it names is a declaration, whatever else the list holds: read below, its values never shown raw.
      for (const item of [declared].flat())
        if (typeof item === "string") {
          const found = reference(item);
          if (found) targets.add(found);
        }
      if (!namesFiles(declared) && !read(path, declared)) unreadable(`${path} (${key})`);
    }
  }
  for (const [targets, read, key] of [
    [serverTargets, serverFile, "mcpServers"],
    [hookTargets, hookFile, "hooks"],
    [lspTargets, lspMap, "lspServers"],
    [monitorTargets, monitorList, "monitors"],
  ] as const) {
    for (const path of targets) {
      const content = byPath.get(path);
      if (!content) continue;
      const value = json(content);
      if (MANIFESTS.includes(path) && isObject(value) && namesFiles(value[key])) continue;
      if (!read(path, value)) unreadable(path);
    }
  }
  // A script a manifest's hooks list names (its first line a `#!`, which no JSON starts with) is shown in full when a
  // hook runs it. Every other declaration, malformed or not, stays out of the raw text.
  const script = (p: string) =>
    named.has(p) && ![serverTargets, lspTargets, monitorTargets].some((t) => t.has(p)) && byPath.get(p)![0] === 0x23 && byPath.get(p)![1] === 0x21;
  const declarations = new Set([...serverTargets, ...hookTargets, ...lspTargets, ...monitorTargets, ...MANIFESTS].filter((p) => byPath.has(p) && !script(p)));
  // Every file directly in `bin/` is a command the agent can run by its name, in place of any other of that name.
  for (const path of byPath.keys())
    if (path.startsWith(BIN) && !path.includes("/", BIN.length) && !declarations.has(path))
      out.push({ key: `command:${path}`, kind: "command", label: path.slice(BIN.length), text: shownFile(byPath.get(path)) });
  for (const path of [...named].sort())
    if (!declarations.has(path) && !out.some((e) => e.key === `command:${path}`))
      out.push({ key: `file:${path}`, kind: "file", label: path, text: shownFile(byPath.get(path)) });
  return { entries: out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)), declarations };
}

/**
 * A native revision against the pinned one (`before`), as a screen shows it: what each runs, and,
 * when there is a pinned one, every other file that differs (a server may import any of them).
 * `changed` compares the whole revisions (their digests), `digest` is the new one's with the manifest files the review
 * reads: the token covers it.
 * `code`: a file that differs is more than markdown no hook or server names (against no pinned revision: any such file).
 */
/** Skills', commands' and agents' markdown: its text is on the screen's other sections already. */
const isMarkdown = (path: string) => path.toLowerCase().endsWith(".md");

export function nativeReview(before: PluginFile[] | undefined, after: PluginFile[] | undefined) {
  const digest = (f: PluginFile[] | undefined) => (f?.length ? contentDigest(f) : null);
  const { entries: was, declarations: wasDeclared } = readNative(before);
  const { entries: now, declarations } = readNative(after);
  // Markdown no hook or server names: listed by path only (its text is on the screen's other sections).
  const runs = new Set(
    [...was, ...now]
      .filter((e) => e.kind === "file")
      .map((e) => e.label)
      .concat([...wasDeclared, ...declarations]),
  );
  const instructions = (path: string) => isMarkdown(path) && !runs.has(path);
  let code = !before?.length && (after ?? []).some((f) => !instructions(f.path));
  if (before?.length) {
    const a = new Map(before.map((f) => [f.path, f.content]));
    const b = new Map((after ?? []).map((f) => [f.path, f.content]));
    const same = (x?: Uint8Array, y?: Uint8Array) => !!x && !!y && Buffer.from(x).equals(Buffer.from(y));
    for (const path of [...new Set([...a.keys(), ...b.keys()])].sort()) {
      if (same(a.get(path), b.get(path))) continue;
      if (instructions(path)) {
        if (a.has(path)) was.push({ key: `instructions:${path}`, kind: "instructions", label: path, text: "before" });
        if (b.has(path)) now.push({ key: `instructions:${path}`, kind: "instructions", label: path, text: "after" });
        continue;
      }
      code = true;
      // A declaration that changed: said so, never with its raw text (its values may be credentials).
      if (declarations.has(path) || wasDeclared.has(path)) {
        if (a.has(path)) was.push({ key: `declaration:${path}`, kind: "declaration", label: path, text: "before" });
        if (b.has(path)) now.push({ key: `declaration:${path}`, kind: "declaration", label: path, text: "after" });
        continue;
      }
      if ([...now, ...was].some((e) => e.key === `file:${path}` || e.key === `command:${path}`)) continue;
      if (a.has(path)) was.push({ key: `file:${path}`, kind: "file", label: path, text: shownFile(a.get(path)) });
      if (b.has(path)) now.push({ key: `file:${path}`, kind: "file", label: path, text: shownFile(b.get(path)) });
    }
  }
  // Any change to the revision counts, whatever its files are named: nothing is carved out.
  // With the manifest files the review reads: its token changes with that list.
  const read = digest(after);
  return { before: was, after: now, changed: digest(before) !== read, code, digest: read && `${read} ${MANIFESTS.join(" ")}` };
}
