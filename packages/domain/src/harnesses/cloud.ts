import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { harnesses } from "../db/schema.ts";
import { secretAad, type SecretBox } from "../secrets.ts";
import { payerOf } from "../spending/own-key.ts";
import type { CloudKind, Effort } from "./model.ts";

export type { CloudKind } from "./model.ts";

/** What a cloud session needs from its harness, without the key. */
export type CloudHarnessConfig = {
  kind: CloudKind;
  baseUrl?: string;
  model: string;
  systemPrompt: string;
  maxTokens?: number;
  effort?: Effort;
  temperature?: number;
};

/** Where a harness's API key is sealed: its AAD names the row and the column. */
export const apiKeyAad = (harnessId: string) => secretAad("harnesses", harnessId, "api_key");

/**
 * A cloud harness with its API key opened. Server-only: the key goes to the provider and nowhere
 * else (no procedure returns it). Throws when the harness isn't a cloud harness of the workspace.
 */
/**
 * Which sealed key a harness holds, never the key: its sealed text's random IV, new at each seal and stored in plain beside it,
 * and who pays for it (`payerOf`). A call carries the tag it was made ready with; its gate admits it only while the harness's is the same, then takes the tag's payer (`decide`).
 */
export const keyTagOf = (h: { apiKeySealed: string | null; type: string; access: string }) =>
  `${h.apiKeySealed === null ? "none" : (h.apiKeySealed.split(".").at(-2) ?? "sealed")}:${payerOf(h).kind}`;
/** Who pays for a call made ready with `tag` (`keyTagOf`). */
export const tagPayer = (tag: string): "owner" | "workspace" => (tag.endsWith(":owner") ? "owner" : "workspace");

export async function loadCloudHarness(
  db: Db,
  secrets: SecretBox,
  workspaceId: string,
  id: string,
): Promise<CloudHarnessConfig & { apiKey?: string; keyTag: string }> {
  const [row] = await db
    .select()
    .from(harnesses)
    .where(and(eq(harnesses.id, id), eq(harnesses.workspaceId, workspaceId), eq(harnesses.type, "cloud")));
  if (!row) throw new Error("Cloud harness not found");
  return {
    kind: row.kind as CloudKind,
    ...(row.baseUrl === null ? {} : { baseUrl: row.baseUrl }),
    model: row.model ?? "",
    systemPrompt: row.systemPrompt ?? "",
    ...(row.maxTokens === null ? {} : { maxTokens: row.maxTokens }),
    ...(row.effort === null ? {} : { effort: row.effort }),
    ...(row.temperature === null ? {} : { temperature: row.temperature }),
    ...(row.apiKeySealed === null ? {} : { apiKey: secrets.open(row.apiKeySealed, apiKeyAad(row.id)) }),
    keyTag: keyTagOf(row),
  };
}
