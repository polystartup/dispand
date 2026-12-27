import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { toolSignIns } from "../db/schema.ts";
import { newId } from "../ids.ts";
import type { SecretBox } from "../secrets.ts";
import { replaceOwn, sealOwn } from "./oauth-store.ts";

// A person's own sign-in on a tool, as the callback leaves it, without an authorization server.

const ISSUER = "https://as.test";

/** `userId` signs in on the tool as `account`: a new sign-in, whose calls carry `Bearer at-<account>`. Gives its id. */
export async function signInOwn(
  { db, secrets, workspaceId }: { db: Db; secrets: SecretBox; workspaceId: string },
  toolId: string,
  userId: string,
  account = userId,
): Promise<string> {
  const id = newId("signin");
  const current = { id };
  const tokens = { access_token: `at-${account}`, token_type: "Bearer", issuer: ISSUER };
  const state = { signIn: `${account}-${id}`, current: ISSUER, issuers: { [ISSUER]: { tokens } } };
  const row = { id, workspaceId, toolId, userId, ...sealOwn(secrets, toolId, userId, state), oauthStatus: "connected" as const };
  await db.transaction(async (tx) => {
    // Held, as the callback holds it (`personStore`).
    const [was] = await tx
      .select()
      .from(toolSignIns)
      .where(and(eq(toolSignIns.toolId, toolId), eq(toolSignIns.userId, userId)))
      .for("update");
    if (!was) return tx.insert(toolSignIns).values(row);
    const { id: _id, ...signedIn } = row;
    return tx
      .update(toolSignIns)
      .set({ ...signedIn, createdAt: new Date() })
      .where(eq(toolSignIns.id, (current.id = await replaceOwn(tx, was))));
  });
  return current.id;
}
