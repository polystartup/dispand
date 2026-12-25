import type { HarnessModel } from "@dispand/runner-protocol";
import { z } from "zod";
import type { CloudKind } from "../harnesses/cloud.ts";
import { SayError } from "../messages/index.ts";
import { LIST_PRICES } from "../spending/prices.ts";

/** Where each provider's API lives when the harness doesn't set a base URL. */
export const DEFAULT_BASE_URLS: Record<Exclude<CloudKind, "openai-compatible">, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
};

/**
 * The most tokens a model takes in, by id: its context window, or its stated input limit when
 * lower (OpenAI's GPT-5 family). Matched anywhere in the id, so a gateway's `anthropic/claude-…`
 * counts too. Any other model gets `DEFAULT_CONTEXT_LIMIT`: set too high, a call is refused once
 * and made again smaller (`contextTooLong`); set too low, a chat would forget for nothing.
 */
const CONTEXT_LIMITS: [RegExp, number][] = [
  [/claude-(?:fable|mythos)|claude-(?:opus|sonnet|haiku)-(?:4[-.][6-9]|[5-9])/i, 1_000_000],
  [/claude/i, 200_000],
  [/gpt-6|gpt-5\.(?:[4-9]|\d\d)(?!-(?:mini|nano))/i, 922_000],
  [/gpt-5/i, 272_000],
  [/gpt-4\.1/i, 1_000_000],
  [/\bo[134]\b/i, 200_000],
];
export const DEFAULT_CONTEXT_LIMIT = 128_000;

/**
 * The tokens a call's input may take (`budgetContext`): the model's limit less the answer's room
 * (the harness's max tokens, else an eighth of the limit; at most half), and a fifth of that to
 * spare, since tokens are estimated, not counted.
 */
export function contextBudget(h: { model: string; maxTokens?: number }): number {
  const limit = contextLimit(h.model);
  return Math.floor((limit - Math.min(h.maxTokens ?? limit / 8, limit / 2)) * 0.8);
}

const contextLimit = (model: string) => CONTEXT_LIMITS.find(([pattern]) => pattern.test(model))?.[1] ?? DEFAULT_CONTEXT_LIMIT;

/** What Anthropic's client asks a call to write at most when the harness sets nothing; no default cap is higher. */
const DEFAULT_OUTPUT = 64_000;

/**
 * The most a call may write, sent with every call so its worst case is bounded (and reserved:
 * `spending/reservations.ts`): the harness's max tokens; else Anthropic's default, or on the others
 * the answer room `contextBudget` keeps (an eighth of the model's limit) up to that default: an
 * eighth of a 922K window at $40 a million would reserve $4.61 a call, nearly all of a $5 budget.
 * A provider that refuses a default cap is asked again without it (`openai-chat.ts`, `openai-responses.ts`).
 */
export function outputCap(h: { kind: CloudKind; model: string; maxTokens?: number }): number {
  if (h.maxTokens) return h.maxTokens;
  return h.kind === "anthropic" ? DEFAULT_OUTPUT : Math.min(Math.floor(contextLimit(h.model) / 8), DEFAULT_OUTPUT);
}

/** The words of a provider's 400 for a prompt longer than the model takes (`contextTooLong`), which names no output cap. */
export const CONTEXT_TOO_LONG = /prompt is too long|context(?:[ _](?:length|window|size))|maximum context|input token count/i;

/** The start of a provider's message, all its words are read from: any server can be a provider, and `maximum.*` on a long one is quadratic. */
const head = (message: string) => message.slice(0, 2000);

type ProviderError = { status?: number | undefined; message: string; code?: string | null | undefined };

/** Whether `err` is a provider refusing a request longer than the model's context, its prompt and its cap together. */
export function promptTooLong(err: ProviderError): boolean {
  return err.status === 400 && (err.code === "context_length_exceeded" || CONTEXT_TOO_LONG.test(head(err.message)));
}

/**
 * Whether `err` is a provider refusing a request's output cap: the request is made again without it.
 * A prompt too long is never one ("maximum context length is … tokens"): the runner shrinks it.
 */
export function capRefused(err: ProviderError): boolean {
  return err.status === 400 && !promptTooLong(err) && /max_(?:completion_|output_)?tokens|maximum.*(?:output|completion|tokens)/i.test(head(err.message));
}

/** A short, safe reason: never the provider's body, which may echo the key. */
export class ModelListError extends SayError {
  override name = "ModelListError";
}

const Listing = z.object({
  data: z.array(z.object({ id: z.string().min(1).max(200), display_name: z.string().max(200).optional() }).loose()).max(5000),
});

const LISTING_TIMEOUT_MS = 10_000;

/**
 * The models a provider lists for this key: Anthropic `GET /v1/models`, OpenAI and compatible
 * servers `GET /models`. Redirects are refused, so the key only goes to the URL the owner set.
 */
export async function listModels(
  kind: CloudKind,
  baseUrl: string | undefined,
  apiKey: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<HarnessModel[]> {
  const base = (baseUrl ?? (kind === "openai-compatible" ? "" : DEFAULT_BASE_URLS[kind])).replace(/\/+$/, "");
  const url = new URL(kind === "anthropic" ? `${base}/v1/models?limit=1000` : `${base}/models`);
  const headers: Record<string, string> =
    kind === "anthropic"
      ? { "anthropic-version": "2023-06-01", ...(apiKey ? { "x-api-key": apiKey } : {}) }
      : apiKey
        ? { authorization: `Bearer ${apiKey}` }
        : {};
  let response: Response;
  try {
    response = await fetcher(url, { headers, redirect: "error", signal: AbortSignal.timeout(LISTING_TIMEOUT_MS) });
  } catch {
    throw new ModelListError("harness.models.unreachable", { host: url.host });
  }
  if (response.status === 401) throw new ModelListError("harness.models.keyRefused");
  if (response.status === 403) throw new ModelListError("harness.models.keyNoAccess");
  if (response.status === 404) throw new ModelListError("harness.models.notFound", { host: url.host });
  if (!response.ok) throw new ModelListError("harness.models.answered", { host: url.host, status: response.status });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ModelListError("harness.models.notList", { host: url.host });
  }
  const parsed = Listing.safeParse(body);
  if (!parsed.success) throw new ModelListError("harness.models.notList", { host: url.host });
  return parsed.data.data.map((m) => ({ id: m.id, label: m.display_name || m.id }));
}

/** The model a new Anthropic harness starts from when its key lists it. */
const ANTHROPIC_DEFAULT = "claude-opus-5-5";

/**
 * The model a new cloud harness starts from, of those its provider listed: Anthropic's default,
 * else the first the list prices know for the provider, in their order (newest first); on an
 * OpenAI-compatible server, its only model. Null when none is a confident pick: the person chooses.
 */
export function defaultModel(kind: CloudKind, models: HarnessModel[]): string | null {
  if (kind === "openai-compatible") return models.length === 1 ? models[0]!.id : null;
  if (kind === "anthropic" && models.some((m) => m.id === ANTHROPIC_DEFAULT)) return ANTHROPIC_DEFAULT;
  for (const listed of LIST_PRICES) {
    const found = listed.provider === kind && models.find((m) => listed.id.test(m.id));
    if (found) return found.id;
  }
  return null;
}
