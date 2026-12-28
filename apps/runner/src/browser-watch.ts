// A session's browser, watched (protocol 63): while Dispand says someone watches, the runner takes a screenshot of it
// about once a second, over the supervisor's own connection to the browser (`SessionTools.screenshot`), and sends it
// when it changed. The agent's calls and transcript never see these.
import { createHash } from "node:crypto";
import { type BrowserFrameMessage, MAX_FRAME_BASE64 } from "@dispand/runner-protocol";
import type { SessionTools } from "./sandbox/tools.ts";

/** One frame a second: a screenshot takes about 35 ms and 2% of a core in the browser's worker. */
export const FRAME_EVERY_MS = 1000;

type Frame = Omit<BrowserFrameMessage, "type" | "sessionId">;
type Watch = { until: number; last?: string; timer?: NodeJS.Timeout };

/** The page's origin: never its path or query, which may hold what the page was given. Undefined for `about:blank` and the like. */
export function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const { origin } = new URL(url);
    return origin === "null" || origin.length > 300 ? undefined : origin;
  } catch {
    return undefined;
  }
}

/** A session's browser now: its JPEG and origin, or nothing to show (no browser open, or a frame over the bound). */
async function frameOf(tools: SessionTools | undefined): Promise<Frame> {
  const shot = await tools?.screenshot().catch(() => undefined);
  if (!shot) return {};
  const image = shot.result.content?.find((c) => c.type === "image");
  const origin = originOf(shot.url);
  // shortcut: a page whose JPEG passes the bound shows as its origin alone; lower the quality if real pages do.
  const jpeg = image?.type === "image" && image.mimeType === "image/jpeg" && image.data.length <= MAX_FRAME_BASE64 ? image.data : undefined;
  return { ...(jpeg ? { jpeg } : {}), ...(origin ? { origin } : {}) };
}

export class BrowserWatches {
  private readonly watches = new Map<string, Watch>();

  private readonly toolsOf: (sessionId: string) => SessionTools | undefined;
  private readonly send: (msg: BrowserFrameMessage) => boolean;

  constructor(toolsOf: (sessionId: string) => SessionTools | undefined, send: (msg: BrowserFrameMessage) => boolean) {
    this.toolsOf = toolsOf;
    this.send = send;
  }

  /** Watched for `seconds` from now (each watch says it again), or no more (0). */
  watch(sessionId: string, seconds: number): void {
    const watch = this.watches.get(sessionId);
    if (seconds === 0) return this.end(sessionId);
    const until = Date.now() + seconds * 1000;
    // Said again, its next frame goes even unchanged: a server that lost its watch (a restart) and asks anew has none.
    if (watch) Object.assign(watch, { until, last: undefined });
    else {
      const fresh: Watch = { until };
      this.watches.set(sessionId, fresh);
      void this.tick(sessionId, fresh);
    }
  }

  private end(sessionId: string) {
    clearTimeout(this.watches.get(sessionId)?.timer);
    this.watches.delete(sessionId);
  }

  private async tick(sessionId: string, watch: Watch) {
    if (Date.now() >= watch.until) return this.end(sessionId);
    const tools = this.toolsOf(sessionId);
    const frame = await frameOf(tools);
    // Ended, replaced or past its time while the screenshot was taken.
    if (this.watches.get(sessionId) !== watch) return;
    if (Date.now() >= watch.until) return this.end(sessionId);
    const key = createHash("sha256")
      .update(`${frame.origin ?? ""}\n${frame.jpeg ?? ""}`)
      .digest("base64");
    // Sent only when it changed; one not sent (the runner offline) goes again at the next tick.
    if (key !== watch.last && this.send({ type: "browser.frame", sessionId, ...frame })) watch.last = key;
    // A session that ended said so once (a frame with nothing to show): its watch ends with it.
    if (!tools && watch.last === key) return this.end(sessionId);
    watch.timer = setTimeout(() => void this.tick(sessionId, watch), FRAME_EVERY_MS);
    watch.timer.unref();
  }
}
