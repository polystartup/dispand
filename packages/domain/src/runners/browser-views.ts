import { BROWSER_WATCH_PROTOCOL, type BrowserFrameMessage, type ServerToRunner } from "@dispand/runner-protocol";
import { meter } from "../telemetry/index.ts";

const counts = meter("runners");
const counted = (result: "started" | "unavailable" | "ended") => counts.counter("dispand.browser.watches").add(1, { "dispand.result": result });

/** What a watched session's browser shows: its page as a JPEG (base64) and the page's origin; neither while it shows none. */
export type BrowserView = { jpeg?: string; origin?: string };
/** Gets each view as it comes, then `null` once the watch ended on the runner's side (its connection left). */
export type BrowserWatcher = (view: BrowserView | null) => void;

/**
 * Where a session's live browser meets the people watching it (`runs.browser`). Frames never go through the database, and
 * nothing of one, its origin included, reaches a log or telemetry. This process's own (`LocalBrowserViews`) unless
 * replaced: an installation running several processes, where a runner's connection may be on another than the person's
 * stream, gives the hub one that carries frames between them.
 */
export interface BrowserViews {
  /** Starts a watch of `sessionId` on runner `runnerId`: views go to `watcher` until the stop it returns. Undefined: no live view of it from here. */
  watch(runnerId: string, sessionId: string, watcher: BrowserWatcher): (() => void) | undefined;
  /** A frame brought by runner `runnerId`'s connection to this process. */
  frame(runnerId: string, msg: BrowserFrameMessage): void;
}

/** How long a runner keeps sending after a `browser.watch`; said again every `WATCH_RENEW_MS` while someone watches. */
export const WATCH_SECONDS = 30;
export const WATCH_RENEW_MS = 10_000;

/** The hub's side of a local watch: whether a runner's connection here takes watches, and a write to it. */
export type RunnerLink = {
  protocol(runnerId: string): number | undefined;
  send(runnerId: string, msg: Extract<ServerToRunner, { type: "browser.watch" }>): Promise<unknown>;
};

type Watch = { runnerId: string; watchers: Set<BrowserWatcher>; last?: BrowserView; timer?: NodeJS.Timeout };

/** Watches of the runners whose connection is on this process. */
export class LocalBrowserViews implements BrowserViews {
  private readonly watches = new Map<string, Watch>();
  private readonly link: RunnerLink;

  constructor(link: RunnerLink) {
    this.link = link;
  }

  watch(runnerId: string, sessionId: string, watcher: BrowserWatcher): (() => void) | undefined {
    if ((this.link.protocol(runnerId) ?? 0) < BROWSER_WATCH_PROTOCOL) return (counted("unavailable"), undefined);
    let watch = this.watches.get(sessionId);
    // The session went to another runner meanwhile (a resume): the old watch ends.
    if (watch && watch.runnerId !== runnerId) this.end(sessionId, watch);
    watch = this.watches.get(sessionId);
    if (!watch) {
      counted("started");
      const fresh: Watch = { runnerId, watchers: new Set() };
      this.watches.set(sessionId, fresh);
      this.renew(sessionId, fresh);
      fresh.timer = setInterval(() => this.renew(sessionId, fresh), WATCH_RENEW_MS);
      fresh.timer.unref();
      watch = fresh;
    }
    const mine = watch;
    mine.watchers.add(watcher);
    if (mine.last) watcher(mine.last);
    return () => {
      mine.watchers.delete(watcher);
      if (mine.watchers.size === 0 && this.watches.get(sessionId) === mine) {
        this.drop(sessionId, mine);
        void this.link.send(runnerId, { type: "browser.watch", sessionId, seconds: 0 }).catch(() => undefined);
      }
    };
  }

  frame(runnerId: string, msg: BrowserFrameMessage): void {
    const watch = this.watches.get(msg.sessionId);
    // Only the runner the watch went to: another can't show a session it doesn't run.
    if (watch?.runnerId !== runnerId) return;
    const view: BrowserView = { ...(msg.jpeg ? { jpeg: msg.jpeg } : {}), ...(msg.origin ? { origin: msg.origin } : {}) };
    watch.last = view;
    for (const watcher of watch.watchers) watcher(view);
  }

  private renew(sessionId: string, watch: Watch) {
    // Gone from this process (its runner's connection left): its watchers learn it and may ask again.
    if ((this.link.protocol(watch.runnerId) ?? 0) < BROWSER_WATCH_PROTOCOL) return this.end(sessionId, watch);
    void this.link.send(watch.runnerId, { type: "browser.watch", sessionId, seconds: WATCH_SECONDS }).then(
      (sent) => (sent === false ? this.end(sessionId, watch) : undefined),
      () => this.end(sessionId, watch),
    );
  }

  private end(sessionId: string, watch: Watch) {
    if (this.watches.get(sessionId) !== watch) return;
    counted("ended");
    this.drop(sessionId, watch);
    for (const watcher of watch.watchers) watcher(null);
  }

  private drop(sessionId: string, watch: Watch) {
    clearInterval(watch.timer);
    this.watches.delete(sessionId);
  }
}
