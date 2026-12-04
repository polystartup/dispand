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
      const rows = await db
        .select({ id: toolsTable.id, url: toolsTable.url, auth: toolsTable.auth, actions: toolsTable.actions, actionsError: toolsTable.actionsError })
        .from(toolsTable)
        .where(and(isNotNull(toolsTable.url), isNull(toolsTable.urlSealed)));
      for (const row of rows) {
        const split = splitSecretUrl(row.url!);
        if (!split.secretUrl) continue;
        try {
          const updated = await db
            .update(toolsTable)
            // Its cached listing too: a server that echoed the secret back had it kept unredacted.
            .set({
              url: split.url,
              urlSealed: secrets.seal(JSON.stringify(split.secretUrl), urlAad(row.id)),
              actions: redact(row.actions, {}, split.secretUrl.secrets),
              actionsError: row.actionsError === null ? null : redact(row.actionsError, {}, split.secretUrl.secrets),
              // An OAuth tool can't hold a secret URL: it stops until a manager gives it a URL without one.
              ...(row.auth === "oauth" ? { oauthStatus: "reauthorize" as const } : {}),
            })
            // Only as read: another instance's change (a new URL, a refreshed listing) wins.
            .where(
              and(
                eq(toolsTable.id, row.id),
                eq(toolsTable.url, row.url!),
                isNull(toolsTable.urlSealed),
                sql`${toolsTable.actions} = ${JSON.stringify(row.actions)}::jsonb`,
              ),
            )
            .returning({ id: toolsTable.id });
          sealed += updated.length;
        } catch (err) {
          logError("tools.seal_urls failed", err, { ref: row.id });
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
