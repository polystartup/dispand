import { ShowInput } from "../artifacts/show.ts";
import { MAX_JSON_BYTES } from "../plugins/fs.ts";
import { MAX_MARKETPLACE_BYTES } from "../plugins/marketplace.ts";
import { MAX_RESPONSE_BYTES } from "../tools/inbound.ts";
import { MAX_ITEM_BYTES } from "../tools/poll.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../triggers/webhooks.ts";
import type { Kind } from "./format.ts";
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

/** Each place of a record that may hold a text longer than a line, which is then in pieces: a list of them, joined as the record is. */
export const LONG: Partial<Record<Kind, Record<string, Long>>> = {
  items: { content: { max: MAX_ITEM_CONTENT } },
  pages: { "approvals[].code": { max: maxOf(ShowInput.shape.code) } },
  // The numbers of a file may be longer once written again: `1e20` takes 21 characters.
  plugins: { "entry.manifest": { max: 6 * MAX_MARKETPLACE_BYTES, json: "object", apart: true } },
  tools: { "plugin.upstream.url": { max: MAX_PLUGIN_URL } },
  // What an authorization server sent, which the product reads no more of. A plugin's address has a limit of its own, below it.
  secrets: { value: { max: MAX_RESPONSE_BYTES } },
};
