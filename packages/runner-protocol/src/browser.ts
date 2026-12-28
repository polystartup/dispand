import { z } from "zod";
import { id, string } from "./bounds.ts";

/** A frame's JPEG, base64: at most about 512 KiB, so a frame fits in one message with room to spare. */
export const MAX_FRAME_BASE64 = 700_000;

/**
 * Someone watches a session's browser (`BROWSER_WATCH_PROTOCOL`): the runner sends its frames for `seconds` from now, and
 * the server says it again while they watch. 0 stops at once. Not numbered, not acked: a lost one ends with its time.
 */
export const BrowserWatchMessage = z.object({ type: z.literal("browser.watch"), sessionId: id(), seconds: z.int().min(0).max(60) });

/**
 * A watched session's browser as it is now, sent when it changes: its page as a JPEG, and the page's origin. No `jpeg`: the
 * session has no browser open to show (its agent opened none yet, or closed it). Not acked: the next frame replaces it.
 */
export const BrowserFrameMessage = z.object({
  type: z.literal("browser.frame"),
  sessionId: id(),
  jpeg: z.base64().max(MAX_FRAME_BASE64).optional(),
  /** `https://example.com`, `http://localhost:3000`: never a path or a query, which may hold what the page was given. */
  origin: string(300).optional(),
});
export type BrowserFrameMessage = z.infer<typeof BrowserFrameMessage>;
