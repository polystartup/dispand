import { ChevronRight, Globe } from "lucide-react";
import { createContext, useEffect, useId, useReducer, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api.ts";
import type { WorkStep } from "../../lib/assistant-runtime.ts";
import { refused } from "../../lib/run-watch.ts";

// While the agent works with its Browser, a person who may open the run can watch what that browser shows, a frame a
// second at most (`runs.browser`). Closed by default: an open view holds a connection, and it is closed again with the turn.

/**
 * The run whose thread this is, and its chat's step when it has one, for a view of its Browser. `turn`: the owner's
 * message the running turn answers, so a view opened in it stays open while that turn runs, and the next starts closed.
 */
export type BrowserTarget = { runId: string; stepRunId?: string; turn?: string };
export const BrowserRun = createContext<BrowserTarget | null>(null);

// A Browser action as a CLI names it (mcp__x__browser_click, x.browser_click) or as a stored trace labels it ("Browser browser_click").
const BROWSER_ACTION = /(^|__|\.| )browser_[a-z_]+$/;
export const usesBrowser = (steps: WorkStep[]) => steps.some((s) => s.kind === "trace" && BROWSER_ACTION.test(s.text));
/** The newest stored row of a Browser action: a tool row's text is the tool's name. */
export const browserStep = (messages: readonly { role: string; text: string; stepRunId?: string | null }[]) =>
  messages.findLast((m) => m.role === "tool" && BROWSER_ACTION.test(m.text));

type View =
  { type: "connecting" } | { type: "frame"; jpeg: string | null; origin: string | null } | { type: "idle" } | { type: "unavailable" } | { type: "refused" };

/** After a dropped connection, the next try waits this long. */
export const RECONNECT_MS = 2000;

function useBrowserView({ runId, stepRunId }: BrowserTarget): View {
  const [view, setView] = useState<View>({ type: "connecting" });
  useEffect(() => {
    const stop = new AbortController();
    void (async () => {
      while (!stop.signal.aborted) {
        try {
          for await (const event of await api.runs.browser({ runId, ...(stepRunId ? { stepRunId } : {}) }, { signal: stop.signal })) setView(event);
        } catch (err) {
          // Not theirs to read any more, or signed out: nothing of it stays.
          if (refused(err) || (err as { code?: unknown } | null)?.code === "UNAUTHORIZED") return setView({ type: "refused" });
        }
        if (stop.signal.aborted) return;
        // A frame shown is no longer live: the view says it reconnects.
        setView({ type: "connecting" });
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS));
      }
    })();
    return () => stop.abort();
  }, [runId, stepRunId]);
  return view;
}

function Screen({ target }: { target: BrowserTarget }) {
  const { t } = useTranslation("chat");
  const view = useBrowserView(target);
  const frame = view.type === "frame" && view.jpeg ? view : undefined;
  const origin = view.type === "frame" ? view.origin : null;
  const note = view.type === "frame" ? (view.jpeg ? null : t("browserNoPage")) : t(`browser_${view.type}` as "browser_connecting");
  return (
    <figure className="mt-1 mb-2 overflow-hidden rounded-xl border border-line bg-surface">
      <figcaption className="flex min-h-9 items-center gap-2 border-b border-line px-3 text-[13px] text-muted">
        <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${frame ? "bg-accent motion-safe:animate-pulse" : "bg-muted"}`} />
        <span className="shrink-0 text-fg">{t(frame ? "browserLive" : "browserTitle")}</span>
        {origin && (
          <span className="min-w-0 truncate" title={origin} dir="ltr">
            {origin}
          </span>
        )}
      </figcaption>
      {frame ? (
        <img src={`data:image/jpeg;base64,${frame.jpeg}`} alt={origin ? t("browserAltAt", { origin }) : t("browserAlt")} className="block h-auto w-full" />
      ) : (
        <p role="status" className="grid aspect-video place-items-center px-6 text-center text-[13px] text-muted">
          {note}
        </p>
      )}
    </figure>
  );
}

// Per run: the turn whose work offered the view, and whether it is open. A card splitting a running turn ends its work
// part, and the next one (after the card's own render, with no work part live) offers it again (`browsedIn`), open or
// hidden as it was, even before its first Browser action. By run, not step: a Job's page that moves to another step's
// browser keeps it as it was. A new turn starts closed.
const views = new Map<string, { turn: string | undefined; open: boolean }>();
/** Whether this turn of the run already offered its view. */
export const browsedIn = (target: BrowserTarget) => views.has(target.runId) && views.get(target.runId)!.turn === target.turn;
/** Whether this turn's view of the run is open. */
export const watching = (target: BrowserTarget) => browsedIn(target) && views.get(target.runId)!.open;

/** A button to watch the agent's browser, and the view once opened. */
export function BrowserLive({ target }: { target: BrowserTarget }) {
  const { t } = useTranslation("chat");
  const open = watching(target);
  const [, render] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!browsedIn(target)) views.set(target.runId, { turn: target.turn, open: false });
  }, [target]);
  const toggle = () => {
    views.set(target.runId, { turn: target.turn, open: !open });
    render();
  };
  const id = useId();
  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={toggle}
        className="group flex min-h-11 items-center gap-2 rounded text-[13px] text-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-accent"
      >
        <Globe size={14} aria-hidden />
        <span>{t(open ? "browserHide" : "browserWatch")}</span>
        <ChevronRight size={14} aria-hidden className={`motion-safe:transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      <div id={id}>
        {/* A new target starts from nothing, never with the last one's frame. */}
        {open && <Screen key={`${target.runId}:${target.stepRunId ?? ""}`} target={target} />}
      </div>
    </div>
  );
}

/** A running Job's page: the browser of the live step whose agent last used Browser, not merely the newest step, nor an ended one. */
export function RunBrowser({
  runId,
  messages,
  steps,
}: {
  runId: string;
  messages: Parameters<typeof browserStep>[0];
  steps: readonly { id: string; status: string }[];
}) {
  const live = new Set(steps.filter((s) => s.status === "running" || s.status === "waiting").map((s) => s.id));
  const browsed = browserStep(messages.filter((m) => !m.stepRunId || live.has(m.stepRunId)));
  if (!browsed) return null;
  return (
    <div className="mb-6">
      <BrowserLive target={{ runId, stepRunId: browsed.stepRunId ?? undefined }} />
    </div>
  );
}
