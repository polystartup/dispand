import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { eachScope } from "../db/scope.ts";
import { workspaceScopes } from "../engine/discovery.ts";
import { tools as toolsTable } from "../db/schema.ts";
import { errorKind, logError } from "../log.ts";
import { secretAad, type SecretBox } from "../secrets.ts";
import { emitLog, inSpan, meter, tracer } from "../telemetry/index.ts";
import { redact } from "./inbound.ts";
import { headerAad, splitSecretUrl, urlAad } from "./store.ts";

const traces = tracer("tools");
const counts = meter("tools");

/**
 * At server start: a header sealed before headers were bound to their tool's origin (its AAD
 * without one) is sealed again with the origin the tool calls now. Not a SQL migration: it needs
 * the secret key. A header that already opens is left as it is, so a later start changes nothing;
 * one that opens neither way (another key) stays, and fails at use as before. A failure is logged
 * and doesn't stop the server.
 */
export async function resealToolHeaders(db: Db, secrets: SecretBox): Promise<{ resealed: number }> {
  return inSpan(traces, "tools.reseal_headers", {}, errorKind, async (span) => {
    let resealed = 0;
    // Per workspace (`eachScope`); once, as is, on a single-tenant database.
    await eachScope(db, workspaceScopes, async () => {
      const rows = await db
        .select({ id: toolsTable.id, url: toolsTable.url, headersSealed: toolsTable.headersSealed })
        .from(toolsTable)
        .where(isNotNull(toolsTable.url));
      for (const row of rows) {
        const url = row.url!;
        const headersSealed = { ...row.headersSealed };
        let changed = 0;
        for (const [name, sealed] of Object.entries(row.headersSealed)) {
          if (opens(secrets, sealed, headerAad(row.id, name, url))) continue;
          const legacy = secretAad("tools", row.id, `header:${name}`);
          if (!opens(secrets, sealed, legacy)) continue;
          headersSealed[name] = secrets.seal(secrets.open(sealed, legacy), headerAad(row.id, name, url));
          changed++;
        }
        if (!changed) continue;
        try {
          // Only while the tool still calls the URL read above (the origin it is sealed for) with the headers read: another instance's change wins.
          const updated = await db
            .update(toolsTable)
            .set({ headersSealed })
            .where(and(eq(toolsTable.id, row.id), eq(toolsTable.url, url), sql`${toolsTable.headersSealed} = ${JSON.stringify(row.headersSealed)}::jsonb`))
            .returning({ id: toolsTable.id });
          if (updated.length) resealed += changed;
        } catch (err) {
          logError("tools.reseal failed", err, { ref: row.id });
        }
      }
    });
    span.setAttribute("dispand.tools.resealed", resealed);
    if (resealed > 0) counts.counter("dispand.tools.resealed").add(resealed);
    return { resealed };
  });
}

function opens(secrets: SecretBox, sealed: string, aad: string): boolean {
  try {
    secrets.open(sealed, aad);
    return true;
  } catch {
    return false;
  }
}

/**
 * At server start: a tool URL saved with secrets in it (its user name and password, a query
 * parameter whose name says it holds one) is sealed, and shown as its template from then on, as a
 * URL typed now is. Not a SQL migration: it needs the secret key. A URL sealed already, or holding
 * none, is left as it is, so a later start changes nothing. Its headers still open: they are bound
 * to its origin, which the template keeps. A failure is logged and doesn't stop the server.
 */
export async function sealToolUrls(db: Db, secrets: SecretBox): Promise<{ sealed: number }> {
  return inSpan(traces, "tools.seal_urls", {}, errorKind, async (span) => {
    let sealed = 0;
    await eachScope(db, workspaceScopes, async () => {
      // Their URLs only (a sealed one's template too: a secret it still shows, as a later matcher tells one apart); a full row is read only for one holding a secret.
      const rows = await db.select({ id: toolsTable.id, url: toolsTable.url }).from(toolsTable).where(isNotNull(toolsTable.url));
      for (const { id } of rows.filter((r) => splitSecretUrl(r.url!).secretUrl)) {
        try {
          sealed += await sealOne(db, secrets, id);
        } catch (err) {
          logError("tools.seal_urls failed", err, { ref: id });
        }
      }
    });
    span.setAttribute("dispand.tools.urls_sealed", sealed);
    if (sealed > 0) {
      counts.counter("dispand.tools.urls_sealed").add(sealed);
      emitLog("tools", "info", "tool URLs sealed", { "dispand.tools.urls_sealed": sealed });
    }
    return { sealed };
  });
}

/**
 * Seals tool `id`'s URL if it, or its template, still shows a secret in plain: 1 when sealed. Its cached listing and
 * disabled action names are redacted field by field, as a listing is (`listActions`), and an OAuth
 * tool is marked to re-authorize. The write holds only while the row is as read; a concurrent change
 * (a refreshed listing) is read again, a few times at most.
 */
async function sealOne(db: Db, secrets: SecretBox, id: string): Promise<number> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const [row] = await db.select().from(toolsTable).where(eq(toolsTable.id, id));
    if (!row?.url) return 0;
    const split = splitSecretUrl(row.url);
    if (!split.secretUrl) return 0;
    // A sealed URL keeps the address it calls; only the secrets its template still showed are added.
    const before = row.urlSealed === null ? null : (JSON.parse(secrets.open(row.urlSealed, urlAad(row.id))) as { url: string; secrets: string[] });
    const sealedNow = before ? { url: before.url, secrets: [...new Set([...before.secrets, ...split.secretUrl.secrets])] } : split.secretUrl;
    const clean = <T>(value: T) => redact(value, {}, sealedNow.secrets);
    const updated = await db
      .update(toolsTable)
      .set({
        url: split.url,
        urlSealed: secrets.seal(JSON.stringify(sealedNow), urlAad(row.id)),
        // A server that echoed the secret back had it kept unredacted.
        actions: row.actions.map((a) => ({
          ...a,
          name: clean(a.name),
          description: clean(a.description),
          inputSchema: clean(a.inputSchema),
          ...(a.outputSchema ? { outputSchema: clean(a.outputSchema) } : {}),
        })),
        disabled: row.disabled.map(clean),
        actionsLeftOut: row.actionsLeftOut.map(clean),
        actionsError: row.actionsError === null ? null : clean(row.actionsError),
        // An OAuth tool can't hold a secret URL: it stops until a manager gives it a URL without one.
        ...(row.auth === "oauth" ? { oauthStatus: "reauthorize" as const } : {}),
      })
      .where(
        and(
          eq(toolsTable.id, row.id),
          eq(toolsTable.url, row.url),
          row.urlSealed === null ? isNull(toolsTable.urlSealed) : eq(toolsTable.urlSealed, row.urlSealed),
          sql`${toolsTable.actions} = ${JSON.stringify(row.actions)}::jsonb`,
          sql`${toolsTable.disabled} = ${JSON.stringify(row.disabled)}::jsonb`,
        ),
      )
      .returning({ id: toolsTable.id });
    if (updated.length) return 1;
  }
  return 0;
}
