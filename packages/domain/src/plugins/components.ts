import { ORPCError } from "@orpc/server";
import { eq } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { skillPackages } from "../db/schema.ts";
import { PLATFORM_SKILL } from "../skills/package.ts";
import { Headers, Url, type ToolFields } from "../tools/store.ts";
import type { PluginMcpServer } from "./read-plugin.ts";
import { message, type MessageKey, type MessageValues } from "../messages/index.ts";

/**
 * What a value filling a URL placeholder may hold: characters a URL's path and query keep as
 * they are (RFC 3986 unreserved), so the server sees it spelled exactly so and `redact` finds it
 * in what comes back.
 */
export const URL_SECRET = /^[A-Za-z0-9._~-]+$/;

/**
 * Whether every placeholder of a URL template lands in its path or query, never its scheme,
 * user, host, port or fragment, as the URL parser the request goes through reads it: each
 * placeholder becomes a marker URLs keep as it is, and the parsed URL must hold each in its path
 * or query only.
 */
export function placeholdersInPathOrQuery(template: string): boolean {
  const markers: string[] = [];
  const marked = replacePlaceholders(template, () => {
    const marker = `dispandsetting${markers.length}x`;
    markers.push(marker);
    return marker;
  });
  if (!URL.canParse(marked)) return false;
  const url = new URL(marked);
  const kept = url.pathname + url.search;
  const rest = url.protocol + url.username + url.password + url.host + url.hash;
  return markers.every((m) => kept.includes(m) && !rest.includes(m));
}

/** `${VAR}` and `${VAR:-default}`, as Claude Code expands them in `.mcp.json`. */
const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * `text` up to its last `}`: no placeholder ends past it. Matching only there keeps the search
 * linear: on the whole text, each `${a:-` of a long run with no `}` after it would scan to the end.
 */
export const throughLastBrace = (text: string) => text.slice(0, text.lastIndexOf("}") + 1);

const replacePlaceholders = (text: string, replace: (name: string, fallback: string | undefined) => string) => {
  const head = throughLastBrace(text);
  return head.replace(PLACEHOLDER, (_, name: string, fallback: string | undefined) => replace(name, fallback)) + text.slice(head.length);
};

export const hasPlaceholder = (text: string) => throughLastBrace(text).search(PLACEHOLDER) !== -1;

function bad(key: MessageKey, values?: MessageValues): never {
  throw new ORPCError("BAD_REQUEST", message(key, values));
}

/**
 * `text` with its placeholders filled from the owner's settings, else their defaults (public,
 * from the plugin); each setting used is added to `used`. Values never reach an error.
 */
function fill(text: string, values: Record<string, string>, server: string, used: string[] = []): string {
  return replacePlaceholders(text, (name, fallback) => {
    const value = values[name];
    if (value) {
      used.push(value);
      return value;
    }
    if (fallback === undefined) bad("plugins.component.needsSetting", { server, name });
    return fallback;
  });
}

/** `s` cut to `max` code points. */
const cut = (s: string, max: number) => [...s].slice(0, max).join("");

/**
 * The HTTP tool a plugin's HTTP server becomes, its placeholders filled from `values`. A
 * placeholder in the URL makes the whole URL a secret: the tool shows its template and calls
 * the filled one, sealed. The headers are sealed when the tool is saved (`insertTool`).
 */
export function httpTool(server: Extract<PluginMcpServer, { type: "http" }>, values: Record<string, string>, pluginId: string): Omit<ToolFields, "name"> {
  // The form's limit first: everything after reads the whole URL.
  if (server.url.length > 2000) bad("plugins.component.urlTooLong", { server: server.name });
  const secret = hasPlaceholder(server.url);
  // Only a path or query is kept as it is written: a host is lower-cased (and may be encoded).
  if (secret && !placeholdersInPathOrQuery(server.url)) bad("plugins.component.settingInHost", { server: server.name });
  const urlSecrets: string[] = [];
  const url = fill(server.url, values, server.name, urlSecrets);
  if (!urlSecrets.every((v) => URL_SECRET.test(v))) bad("plugins.component.settingCharacters", { server: server.name });
  if (!Url.safeParse(url).success) bad("plugins.component.notHttp", { server: server.name });
  const headers = Headers.safeParse(Object.fromEntries(Object.entries(server.headers).map(([name, value]) => [name, fill(value, values, server.name)])));
  if (!headers.success) bad("plugins.component.badHeaders", { server: server.name });
  return {
    url: secret ? server.url : url,
    ...(secret ? { secretUrl: { url, secrets: urlSecrets } } : {}),
    transport: server.transport,
    headers: headers.data,
    plugin: { id: pluginId, component: server.name },
  };
}

/** The server's name as its tool's: a plugin's tools share no name with the owner's own. */
export const toolName = (server: string): string => cut(server.trim() || "server", 100);
/** The name of an agent made from a plugin's file, which may be named with spaces alone. Its component keeps the file's own. */
export const agentName = (file: string): string => file.trim() || "Agent";

/** Retained workspace skills keep their names and agent links when a plugin is reinstalled; the platform skill's name stays free for it. */
export async function skillPackageName(tx: Tx, workspaceId: string, base: string): Promise<string> {
  const packages = await tx.select({ name: skillPackages.name }).from(skillPackages).where(eq(skillPackages.workspaceId, workspaceId));
  const taken = new Set([PLATFORM_SKILL, ...packages.map((p) => p.name)]);
  let name = base;
  for (let n = 2; taken.has(name); n++) {
    const suffix = `-${n}`;
    name = `${base.slice(0, 64 - suffix.length)}${suffix}`;
  }
  return name;
}
