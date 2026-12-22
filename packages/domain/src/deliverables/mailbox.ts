import { eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { tools } from "../db/schema.ts";
import type { SecretBox } from "../secrets.ts";
import type { ToolConnector } from "../tools/mcp.ts";
import { GOOGLE_ISSUER, providesClient, ReauthorizeError } from "../tools/oauth-provider.ts";
import { oauthStore } from "../tools/oauth-store.ts";
import { toolTarget } from "../tools/store.ts";
import { ToolError } from "../tools/errors.ts";
import { gmailMailbox } from "./gmail.ts";
import { type Mailbox, MailboxError } from "./provider.ts";

// The mailbox a deliverable lives in: the workspace's catalog "Gmail" tool, through Gmail's REST API with the token the
// tool's sign-in holds. That token goes to one more address than the tool's own (`docs/security/services.md`): Gmail's
// API, Google's own, and only for a tool made from the catalog entry at exactly its address, signed in at Google's
// authorization server. Anything else has no mailbox here: its deliverables are read-only.

/** The mailbox of `toolId`, and who signed it in (the only person who may save or send through it), or null. */
export async function toolMailbox(
  { db, secrets, tools: connector }: { db: Db; secrets: SecretBox; tools: ToolConnector },
  toolId: string | null,
  fetcher?: typeof fetch,
): Promise<{ mailbox: Mailbox; signer: () => Promise<string | null> } | null> {
  if (!toolId || !connector.accessToken) return null;
  const [row] = await db.select().from(tools).where(eq(tools.id, toolId));
  if (!row || row.kind !== "http" || row.auth !== "oauth" || !providesClient(row)) return null;
  const store = oauthStore(db, secrets, row);
  const target = { ...toolTarget(row, secrets), oauth: store };
  const accessToken = connector.accessToken.bind(connector);
  const token = async (fresh: boolean) => {
    let got: Awaited<ReturnType<NonNullable<ToolConnector["accessToken"]>>>;
    try {
      got = await accessToken(target, fresh);
    } catch (error) {
      if (error instanceof ReauthorizeError) throw new MailboxError("signIn");
      if (error instanceof ToolError) throw new MailboxError("unreachable");
      throw error;
    }
    // Issued by Google's authorization server alone: a token from any other never goes to Gmail's API.
    if (!got || got.issuer.replace(/\/$/, "") !== GOOGLE_ISSUER) throw new MailboxError("signIn");
    return got.token;
  };
  return { mailbox: gmailMailbox(token, fetcher), signer: async () => (await store.read()).signedInBy ?? null };
}
