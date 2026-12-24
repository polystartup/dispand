import { EFFORTS } from "@dispand/runner-protocol";
import { z } from "zod";
import type { MessageKey } from "../messages/index.ts";
import { StorableText } from "../text.ts";

// Pure: the web form checks what it sends with the same schema the procedures do.

/** A cloud harness's provider. */
export const CLOUD_KINDS = ["anthropic", "openai", "openai-compatible"] as const;
export type CloudKind = (typeof CLOUD_KINDS)[number];

export { EFFORTS };
export type Effort = (typeof EFFORTS)[number];

/** The run owner's selection for a single conversation. Null uses the chosen harness's default. */
export const ChatSelection = z.object({
  harnessId: z.string().min(1).max(100),
  model: StorableText(100).trim().min(1).nullable(),
  effort: z.enum(EFFORTS).nullable(),
});
export type ChatSelection = z.infer<typeof ChatSelection>;

export const Name = z.string().trim().min(1).max(100);

// URL.canParse is newer than the browsers this runs in.
function parses(address: string): boolean {
  try {
    new URL(address);
    return true;
  } catch {
    return false;
  }
}

/** `address` without a user name and password (it is returned as it is when it has none). */
export function withoutCredentials(address: string): string {
  const url = new URL(address);
  if (!url.username && !url.password) return address;
  url.username = "";
  url.password = "";
  return url.href;
}

/** What a cloud harness is created or updated with. */
export const CloudFields = z.object({
  type: z.literal("cloud"),
  name: Name,
  kind: z.enum(CLOUD_KINDS),
  baseUrl: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .refine((address) => !parses(address) || withoutCredentials(address) === address, "an address carries no user name or password: the key has its own field")
    .optional(),
  // Omitted on update: keep the stored key. "": no key (clears it on update).
  apiKey: z.string().trim().max(4000).optional(),
  model: z.string().trim().min(1).max(200),
  systemPrompt: StorableText(100_000),
  maxTokens: z.int().min(1).max(1_000_000).optional(),
  effort: z.enum(EFFORTS).optional(),
  temperature: z.number().min(0).max(2).optional(),
});

/** Plain http only reaches this machine: a key never crosses the network in clear. */
export function isLoopback(url: URL): boolean {
  const host = url.hostname;
  return host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Whether a cloud harness of this kind may set a temperature: the others' models refuse one. */
export const takesTemperature = (kind: CloudKind): boolean => kind === "openai-compatible";

/** The rule a cloud harness breaks that the schema can't say alone (`hasKey`: whether it will hold a key), and the field it is on. */
export function cloudRefusal(kind: CloudKind, baseUrl: string | undefined, hasKey: boolean): { field: "baseUrl" | "apiKey"; key: MessageKey } | undefined {
  if (kind === "openai-compatible" && !baseUrl) return { field: "baseUrl", key: "harness.cloud.needsBaseUrl" };
  if (kind !== "openai-compatible" && !hasKey) return { field: "apiKey", key: "harness.cloud.needsKey" };
  if (hasKey && baseUrl && new URL(baseUrl).protocol === "http:" && !isLoopback(new URL(baseUrl))) return { field: "apiKey", key: "harness.cloud.keyHttps" };
}
