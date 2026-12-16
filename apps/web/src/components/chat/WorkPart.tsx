import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import { ChevronRight, FileText, Globe, Pencil, SquareTerminal, Wrench } from "lucide-react";
import { Collapsible } from "radix-ui";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import type { WorkArgs, WorkStep } from "../../lib/assistant-runtime.ts";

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
  for (const step of traces) counts.set(kindOf(step.text), (counts.get(kindOf(step.text)) ?? 0) + 1);
  const said = [...counts].map(([kind, count]) => t(`work_${kind}`, { count }));
  const text = format.list(said);
  return <p className="text-[13px] text-muted">{text.charAt(0).toUpperCase() + text.slice(1)}</p>;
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
          {run.map((trace) => {
            const Icon = KINDS[kindOf(trace.text)].icon;
            return (
              <li key={trace.id} className="flex min-w-0 items-center gap-2 text-[13px] text-faint">
                <Icon size={14} className="shrink-0" aria-hidden />
                <span className="min-w-0 truncate" title={trace.text}>
                  {trace.text}
                </span>
              </li>
            );
          })}
        </ul>
      </div>,
    );
  }
  return <div className="flex min-w-0 flex-col gap-2">{blocks}</div>;
}

export const WorkPart: ToolCallMessagePartComponent<WorkArgs> = ({ args }) => {
  const { t } = useTranslation("chat");
  const format = useFormat();
  const now = useNow(args.live);
  const time = format.duration(new Date(args.from), new Date(args.live ? now : args.to));
  if (args.live)
    return (
      <div className="flex min-w-0 flex-col gap-2">
        <p className="flex min-h-6 items-center gap-2 text-[13px] text-muted">
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-accent motion-safe:animate-pulse" />
          {/* The count is for the eyes: in the thread's live region, a changing text would be read out every second. */}
          <span className="sr-only">{t("workThinking")}</span>
          <span aria-hidden>{t("workThinkingFor", { time })}</span>
        </p>
        <Steps steps={args.steps} />
      </div>
    );
  return (
    <Collapsible.Root className="min-w-0">
      <Collapsible.Trigger className="group flex min-h-11 items-center gap-1 rounded text-[13px] text-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-accent">
        <span>{t("workWorkedFor", { time })}</span>
        <ChevronRight size={14} aria-hidden className="motion-safe:transition-transform group-data-[state=open]:rotate-90" />
      </Collapsible.Trigger>
      <Collapsible.Content className="pb-2">
        <Steps steps={args.steps} />
      </Collapsible.Content>
    </Collapsible.Root>
  );
};
