import { type ToolCallMessagePartComponent, useAuiState } from "@assistant-ui/react";
import { ChevronRight, FileText, Globe, Pencil, SquareTerminal, Wrench } from "lucide-react";
import { Collapsible } from "radix-ui";
import { createContext, type ReactNode, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { useLimitWords } from "../../lib/limits.ts";
import type { CallArg, WorkArgs, WorkStep } from "../../lib/assistant-runtime.ts";
import { StemMark } from "../assistant/StemMark.tsx";
import { BrowserLive, BrowserRun, browsedIn, usesBrowser } from "./BrowserLive.tsx";

// A turn's work as the thread shows it: while the agent works, a line counting up with the steps so
// far under it; once it is done, the same line as a quiet disclosure, collapsed, over the steps.
// The span comes from the stored rows' times (`groupWork`), so a reload shows the same one.

/** The kinds of tool the summary names, by the tool's name (Claude Code's and Codex's). Anything else is "other". */
const KINDS = {
  command: { icon: SquareTerminal, tools: ["Bash", "Shell", "shell", "exec_command", "local_shell"] },
  read: { icon: FileText, tools: ["Read", "Grep", "Glob", "LS", "NotebookRead", "ViewImage"] },
  edit: { icon: Pencil, tools: ["Edit", "MultiEdit", "Write", "NotebookEdit", "apply_patch", "FileChange"] },
  web: { icon: Globe, tools: ["WebFetch", "WebSearch", "web_search"] },
  other: { icon: Wrench, tools: [] as string[] },
};
type Kind = keyof typeof KINDS;
const kindOf = (tool: string): Kind => (Object.keys(KINDS) as Kind[]).find((k) => KINDS[k].tools.includes(tool)) ?? "other";

/** Re-reads the clock every second while `live`. */
function useNow(live: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  return now;
}

/** "Ran 5 commands and read 2 files": what a run of tool calls did. */
function Summary({ traces }: { traces: WorkStep[] }) {
  const { t } = useTranslation("chat");
  const format = useFormat();
  const counts = new Map<Kind, number>();
  for (const step of traces.filter((s) => !s.limit)) counts.set(kindOf(step.text), (counts.get(kindOf(step.text)) ?? 0) + 1);
  const said = [...counts].map(([kind, count]) => t(`work_${kind}`, { count }));
  if (!said.length) return null;
  const text = format.list(said);
  return <p className="text-[13px] text-muted">{text.charAt(0).toUpperCase() + text.slice(1)}</p>;
}

/** A value past this many characters or lines shows its start, the rest one click away. */
const LONG_CHARS = 400;
const LONG_LINES = 6;

/** One argument of a call: its name over its value, whole or its start, and whether Dispand kept only part of it. */
function Arg({ arg }: { arg: CallArg }) {
  const { t } = useTranslation("chat");
  const format = useFormat();
  const [all, setAll] = useState(false);
  const id = useId();
  const lines = arg.value.split("\n");
  const long = arg.value.length > LONG_CHARS || lines.length > LONG_LINES;
  const shown = long && !all ? `${lines.slice(0, LONG_LINES).join("\n").slice(0, LONG_CHARS)}…` : arg.value;
  const chars = format.number(arg.value.length);
  return (
    <div className="flex min-w-0 flex-col">
      <dt className="text-[12px] text-muted">{arg.name}</dt>
      <dd className="min-w-0">
        <span id={id} className="block whitespace-pre-wrap font-mono text-[12px] text-fg [overflow-wrap:anywhere]">
          {shown}
        </span>
        {long && (
          <button
            type="button"
            aria-expanded={all}
            aria-controls={id}
            onClick={() => setAll(!all)}
            className="min-h-11 rounded text-[12px] text-accent hover:underline focus-visible:outline-2 focus-visible:outline-accent"
          >
            {all ? t("argShowLess") : t("argShowAll", { chars })}
          </button>
        )}
        {arg.cut && (all || !long) && <p className="text-[12px] text-muted">{t("argKept", { chars })}</p>}
      </dd>
    </div>
  );
}

/**
 * A tool call's row: its kind's icon and its name, whole. One with arguments is a button, collapsed, its first argument
 * on the line; open, every argument in its order. A row from before them (or an older runner's) has nothing to open.
 */
function Call({ trace }: { trace: WorkStep }) {
  const { t } = useTranslation("agents");
  const words = useLimitWords();
  if (trace.limit)
    return (
      <li className="min-w-0 pl-6 text-[13px] text-muted [overflow-wrap:anywhere]">
        {trace.limit.rule ? t("limits.refused", { rule: words.rule(trace.limit.rule) }) : t("limits.ran")}
      </li>
    );
  const Icon = KINDS[kindOf(trace.text)].icon;
  if (!trace.args?.length)
    return (
      <li className="flex min-w-0 items-start gap-2 text-[13px] text-faint">
        <Icon size={14} className="mt-0.5 shrink-0" aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]">{trace.text}</span>
      </li>
    );
  // Its first line, enough to fill a row: the button's name stays short.
  const headline = trace.args[0]!.value.split("\n", 1)[0]!.slice(0, 200);
  return (
    <li className="min-w-0">
      <Collapsible.Root>
        <Collapsible.Trigger className="group flex min-h-11 w-full min-w-0 items-center gap-2 rounded text-left text-[13px] text-faint hover:text-fg focus-visible:outline-2 focus-visible:outline-accent">
          <Icon size={14} className="shrink-0" aria-hidden />
          {/* Whole, wrapping when it must: the first argument takes only the room left. */}
          <span className="min-w-0 [overflow-wrap:anywhere]">{trace.text}</span>
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted">{headline}</span>
          <ChevronRight size={14} aria-hidden className="shrink-0 motion-safe:transition-transform group-data-[state=open]:rotate-90" />
        </Collapsible.Trigger>
        <Collapsible.Content className="pb-2 pl-6">
          <dl className="flex flex-col gap-2">
            {trace.args.map((arg, i) => (
              <Arg key={`${i}:${arg.name}`} arg={arg} />
            ))}
          </dl>
        </Collapsible.Content>
      </Collapsible.Root>
    </li>
  );
}

/** The steps in order: the agent's words as they came, each run of tool calls under its summary. */
function Steps({ steps }: { steps: WorkStep[] }) {
  const blocks: ReactNode[] = [];
  for (let i = 0; i < steps.length;) {
    const step = steps[i]!;
    if (step.kind === "text") {
      blocks.push(
        <p key={step.id} className="whitespace-pre-wrap break-words text-[14px] leading-relaxed text-muted">
          {step.text}
        </p>,
      );
      i++;
      continue;
    }
    const run: WorkStep[] = [];
    while (steps[i]?.kind === "trace") run.push(steps[i++]!);
    blocks.push(
      <div key={run[0]!.id} className="flex flex-col gap-1">
        <Summary traces={run} />
        <ul className="flex flex-col gap-1">
          {run.map((trace) => (
            <Call key={trace.id} trace={trace} />
          ))}
        </ul>
      </div>,
    );
  }
  return <div className="flex min-w-0 flex-col gap-2">{blocks}</div>;
}

/** Only the live Stem conversation animates. Transcripts and other agents keep the ordinary dot. */
export const StemTurn = createContext<"running" | "done" | null>(null);

/** The thread's: told while the answer is pressed or the steps wait for the pointer, so it doesn't follow the bottom either. */
export const HoldFollow = createContext<((held: boolean) => void) | null>(null);

export const WorkPart: ToolCallMessagePartComponent<WorkArgs> = ({ args }) => {
  const { t } = useTranslation("chat");
  const stem = useContext(StemTurn);
  const browserRun = useContext(BrowserRun);
  const activity = stem === "running" ? (args.steps.at(-1)?.kind === "trace" ? "working" : "thinking") : undefined;
  const working = activity === "working";
  const format = useFormat();
  const now = useNow(args.live);
  const time = format.duration(new Date(args.from), new Date(args.live ? now : args.to));
  // Done, the steps fold away, unless the person went into them while the agent worked: the row they opened, and their
  // focus, stay where they were. One tree for both, so only the line above the steps changes.
  const [kept, setKept] = useState(false);
  // Under the pointer as the turn ends, the steps wait for it to leave the message before they fold: the answer below
  // stays where the person aims or presses (#1099). Before paint, so no click lands between the fold and the wait.
  const root = useRef<HTMLDivElement>(null);
  const [held, setHeld] = useState(false);
  const wasLive = useRef(args.live);
  // A finger down on the answer: a touch screen may not say `:hover` until the tap is over.
  const pressed = useRef(false);
  // The same press, for the thread: it doesn't follow the bottom while it lasts (`HoldFollow`).
  const [pressing, setPressing] = useState(false);
  useEffect(() => {
    const message = root.current?.closest("[data-message-id]");
    if (!args.live || !message) return;
    const down = () => {
      pressed.current = true;
      setPressing(true);
    };
    const up = () => {
      pressed.current = false;
      setPressing(false);
    };
    message.addEventListener("pointerdown", down);
    message.addEventListener("pointerleave", up);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      message.removeEventListener("pointerdown", down);
      message.removeEventListener("pointerleave", up);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      // Ended, the steps' own wait (`held`) takes over from the press.
      setPressing(false);
    };
  }, [args.live]);
  useLayoutEffect(() => {
    const ended = wasLive.current && !args.live;
    wasLive.current = args.live;
    const message = root.current?.closest("[data-message-id]");
    // A touch's `pointerleave` follows its `pointerup`: the steps fold once the tap is done.
    if (!ended || !message || !(message.matches(":hover") || pressed.current)) return;
    setHeld(true);
    const leave = () => setHeld(false);
    message.addEventListener("pointerleave", leave, { once: true });
    return () => message.removeEventListener("pointerleave", leave);
  }, [args.live]);
  // What lands under the answer as the person presses it (the conversation's cost, at the turn's end) would scroll the
  // thread to follow it, moving the answer from under the pointer as surely as the fold would.
  const holdFollow = useContext(HoldFollow);
  // Only the last message's: a pointer resting on an earlier answer doesn't keep the thread from following the next turn.
  const last = useAuiState((s) => s.message.isLast);
  const holding = (held || pressing) && last;
  useLayoutEffect(() => {
    if (!holding || !holdFollow) return;
    holdFollow(true);
    return () => holdFollow(false);
  }, [holding, holdFollow]);
  return (
    <Collapsible.Root
      ref={root}
      className="min-w-0"
      open={args.live || kept || held}
      onOpenChange={(open) => {
        setKept(open);
        setHeld(false);
      }}
    >
      {/* As high as the line it becomes, so the change of line moves nothing. */}
      {args.live ? (
        <p className="flex min-h-11 items-center gap-2 text-[13px] text-muted">
          {activity ? <StemMark state={activity} /> : <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-accent motion-safe:animate-pulse" />}
          {/* The count is for the eyes: in the thread's live region, a changing text would be read out every second. */}
          <span className="sr-only">{t(working ? "workWorking" : "workThinking")}</span>
          <span aria-hidden data-stem-status={activity}>
            {t(working ? "workWorkingFor" : "workThinkingFor", { time })}
          </span>
        </p>
      ) : (
        <Collapsible.Trigger className="group flex min-h-11 items-center gap-1 rounded text-[13px] text-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-accent">
          <span>{t("workWorkedFor", { time })}</span>
          <ChevronRight size={14} aria-hidden className="motion-safe:transition-transform group-data-[state=open]:rotate-90" />
        </Collapsible.Trigger>
      )}
      {args.live && browserRun && (usesBrowser(args.steps) || browsedIn(browserRun)) && <BrowserLive target={browserRun} />}
      {/* Folding, the steps close into the line above them; the app's reduced motion folds them at once (tokens.css). */}
      <Collapsible.Content
        className="data-[state=closed]:animate-collapsible-up data-[state=closed]:overflow-clip data-[state=closed]:duration-190"
        onFocus={() => setKept(true)}
        onClick={() => setKept(true)}
      >
        {/* Padded inside, so the folding box itself closes to nothing. */}
        <div className="pb-2">
          <Steps steps={args.steps} />
        </div>
      </Collapsible.Content>
    </Collapsible.Root>
  );
};
