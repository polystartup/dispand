import { TEXT } from "@dispand/runner-protocol";
import { ShowInput } from "../artifacts/show.ts";
import { MAX_JSON_BYTES } from "../plugins/fs.ts";
import { MAX_MARKETPLACE_BYTES } from "../plugins/marketplace.ts";
import { MAX_RESPONSE_BYTES } from "../tools/inbound.ts";
import { MAX_ITEM_BYTES } from "../tools/poll.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../triggers/webhooks.ts";
import { type Kind, MAX_INLINE } from "./format.ts";
import { maxOf } from "./max.ts";

/** A text that may pass the ceiling of a line alone. */
export type Long = {
  /** In characters: more is refused as its pieces come, never once they are joined. Undefined where the product has no limit. */
  max?: number;
  /** It is JSON someone else defines, as its text: any, or an object. */
  json?: "any" | "object";
  /** Past `MAX_INLINE` it is an entry of its own, which its place names: `{"textId": "tx1"}`. It is then never held whole. */
  apart?: true;
};

/** A delivery's body as JSON, where a control character takes six, and its content type: more than an item a poll read, at three bytes a character. */
export const MAX_ITEM_CONTENT = 6 * Math.max(MAX_ITEM_BYTES, MAX_WEBHOOK_BODY_BYTES) + 2000;
/** An address a plugin gives, of `MAX_JSON_BYTES` at most, as the product shows it: a parameter takes up to twice its length, and a character nine once encoded. */
export const MAX_PLUGIN_URL = 18 * MAX_JSON_BYTES;

/** Words of a prompt's length, or a reason the product stored. */
const TOLD: Long = { max: TEXT };
/** A text no limit of the product's holds, and JSON a model, a tool or a plugin made. */
const FREE: Long = { apart: true };
const MADE: Long = { apart: true, json: "any" };
const START = {
  "start.systemPrompt": FREE,
  "start.prompt": FREE,
  "start.initialContext": FREE,
  "start.askTargets[].description": TOLD,
};
/** What a sign-in's provider gave: in its record, as every secret is. */
const GIVEN: Long = { max: MAX_INLINE };
/** What a session asks, under `at`. */
const asked = (at: string): Record<string, Long> => ({ [`${at}.input`]: MADE, [`${at}.values[].value`]: FREE, [`${at}.question`]: TOLD });

/** Each place of a record that may hold a text longer than a line, which is then in pieces: a list of them, joined as the record is. */
export const LONG: Partial<Record<Kind, Record<string, Long>>> = {
  people: { image: FREE },
  items: { content: { max: MAX_ITEM_CONTENT } },
  pages: { "approvals[].code": { max: maxOf(ShowInput.shape.code) } },
  // The numbers of a file may be longer once written again: `1e20` takes 21 characters.
  plugins: { "entry.manifest": { max: 6 * MAX_MARKETPLACE_BYTES, json: "object", apart: true } },
  tools: { "plugin.upstream.url": { max: MAX_PLUGIN_URL } },
  // What an authorization server sent, which the product reads no more of. A plugin's address has a limit of its own, below it.
  secrets: { value: { max: MAX_RESPONSE_BYTES } },
  jobs: { "def.steps[].prompt": TOLD, "trigger.outputs[].value": FREE, error: TOLD },
  steps: { ...START, "outputs[].value": FREE, error: TOLD },
  messages: { text: FREE, "toolCall.asked": FREE, "shown.asked": FREE, "shown.fields[].value": FREE },
  artifacts: { code: { max: maxOf(ShowInput.shape.code) } },
  queued: { error: TOLD },
  sessions: {
    ...START,
    "queued[].text": FREE,
    "pending.callId": FREE,
    ...asked("pending.payload"),
    "approved.callId": FREE,
    "running.callId": FREE,
    lastEvent: MADE,
  },
  transcript: { text: FREE, "toolCalls[].callId": FREE, "toolCalls[].name": FREE, "toolCalls[].args": MADE, raw: MADE, callId: FREE, name: FREE, result: FREE },
  questions: { ...asked("payload"), "answer.feedback": TOLD, "answer.text": TOLD },
  proposals: { "items[].input": MADE, "items[].shown": MADE, "notes.edits[].before": FREE, "notes.edits[].after": FREE },
  conflicts: { old: MADE, mine: MADE, next: MADE, merged: MADE },
  fires: { message: TOLD },
  eventFires: { message: TOLD },
  polls: { message: TOLD },
  accounts: { accessToken: GIVEN, refreshToken: GIVEN, idToken: GIVEN },
  clients: { jwks: MADE, metadata: MADE },
  resources: { customClaims: MADE, metadata: MADE },
  clientResources: { metadata: MADE },
  refreshTokens: { confirmation: MADE },
  accessTokens: { confirmation: MADE },
};
