import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { type ConnectorApp, resourceUrl } from "./mcp.ts";
import { visibleTextScript } from "../visible-text.ts";

// The shell of Dispand's MCP Apps views: one static page per view, the MCP Apps client and the
// view's script inline, no outside domain. The shell's rules hold for every view built on it:
//
// - it opens no channel to the model: no `tools` capability, no app tool, no model-context or
//   widget-state update, no message (a view may only ask the host to open a link);
// - it renders only the tool's result, never the tool input the host forwards, and every string as text;
// - it takes host messages only from `window.parent` (the transport drops any other window's);
// - it follows the host's theme, light or dark, from `ui/initialize` and its updates.

/** The origin Claude gives an MCP server's views: from the URL a person adds, `<origin>/mcp`. */
export const claudeViewDomain = (mcpUrl: string) => `${createHash("sha256").update(mcpUrl).digest("hex").slice(0, 32)}.claudemcpcontent.com`;

const require = createRequire(import.meta.url);

/**
 * The MCP Apps client as one inline script: the package's bundle, its closing `export` turned into
 * the two names the shell uses, since a view with no resource domain can't load a module.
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

const read = (name: string) => readFileSync(new URL(`./view/${name}`, import.meta.url), "utf8");
let client: string | undefined;

/**
 * A view's page: the shell with `title`, the MCP Apps client, the shell's script and the view's
 * `script`, which defines `render(result, el)` for the shell to call on the tool's result.
 */
export function viewHtml(title: string, script: string): string {
  client ??= appScript();
  const escaped = title.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  // Function replacements: `$` in the scripts stays as written.
  return read("shell.html")
    .replace("<!-- title -->", () => escaped)
    .replace("<!-- script -->", () => `<script type="module">\n${client}${visibleTextScript}${script}\n${read("shell.js")}</script>`);
}

/** A view as the resource `uri` serves it: no connect, resource, frame or base domain, and the origin Claude gives `/mcp`'s views. */
export function viewResource(app: Pick<ConnectorApp, "appUrl">, uri: string, html: string) {
  return {
    uri,
    mimeType: RESOURCE_MIME_TYPE,
    text: html,
    _meta: {
      ui: {
        csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
        domain: claudeViewDomain(resourceUrl(app).href),
        prefersBorder: true,
      },
    },
  };
}
