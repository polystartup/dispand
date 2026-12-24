import { eq } from "drizzle-orm";
import { generateVAPIDKeys } from "web-push";
import type { Db } from "../db/client.ts";
import { pushKeys } from "../db/schema.ts";
import { isSharedBySeveral } from "../db/scope.ts";
import { secretAad, type SecretBox } from "../secrets.ts";

const ID = "vapid";
/** Where the install's VAPID private key is sealed. */
export const vapidAad = secretAad("push_keys", ID, "private_key");

/** The install's VAPID key pair: made the first time it is needed, the private key kept in the secret box. */
export async function vapidKeys(db: Db, secrets: SecretBox): Promise<{ publicKey: string; privateKey: string }> {
  const read = async () => (await db.select().from(pushKeys).where(eq(pushKeys.id, ID)))[0];
  let row = await read();
  if (!row) {
    const made = generateVAPIDKeys();
    // Two first callers at once: one insert wins, both read it.
    await db
      .insert(pushKeys)
      .values({ id: ID, publicKey: made.publicKey, privateKey: secrets.seal(made.privateKey, vapidAad) })
      .onConflictDoNothing();
    row = (await read())!;
  }
  return { publicKey: row.publicKey, privateKey: secrets.open(row.privateKey, vapidAad) };
}

/**
 * Whether the install takes a workspace archive's key pair as its own, so that the browsers it brings go on: only when it holds one
 * organization. Every person of the install uses its one pair, which no workspace's owner may replace for the others. `db`: as opened.
 */
export const adoptsPushKeys = (db: Db): boolean => !isSharedBySeveral(db);

/** A subscription's keys are bound to its endpoint, which never changes for its row. */
export const subscriptionKeysAad = (endpoint: string) => secretAad("push_subscriptions", endpoint, "keys");
