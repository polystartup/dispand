import { useAuiState } from "@assistant-ui/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { SETUP_TOOL } from "../../lib/assistant-runtime.ts";
import { errorMessage } from "../settings/ToolSheet.tsx";
import { useConversationPerson } from "./reader.ts";
import { type Detected, progress, rowOf, type Setup, setupOf, StepList, useManages, useSignIn, wordsOf } from "./SetupPart.tsx";

type Next = { detected: Detected } | { asked: Setup["asked"][number] };

/**
 * The setup's next step, above the message box, so it stays in sight once its card has scrolled away: its action, how many
 * are done, and the whole list when opened. Only for the conversation's person, while a required step is theirs to do.
 */
export function SetupBar({ runId }: { runId: string }) {
  const mine = useConversationPerson() === undefined;
  const card = useAuiState((s) => s.thread.messages.some((m) => m.content.some((p) => p.type === "tool-call" && p.toolName === SETUP_TOOL)));
  // The card keeps it fresh.
  const setup = useQuery({ ...setupOf(runId), enabled: mine && card });
  const manages = useManages();
  const data = setup.data;
  if (!mine || !card || !data) return null;
  const next = nextStep(data, manages);
  return next && <Bar data={data} runId={runId} next={next} onDone={() => void setup.refetch()} />;
}

/** The first step the person can do now. A runner comes last: they may have chosen to connect it later. */
function nextStep({ steps, asked }: Setup, manages: boolean): Next | null {
  const theirs = steps.filter((s): s is Detected => !("tool" in s) && (manages || s.kind === "tool-sign-in"));
  const open = asked.find((s) => s.required && s.state === "open");
  const detected = theirs.find((s) => s.kind !== "runner") ?? (open ? undefined : theirs[0]);
  return detected ? { detected } : open ? { asked: open } : null;
}

function Bar({ data, runId, next, onDone }: { data: Setup; runId: string; next: Next; onDone: () => void }) {
  const { t } = useTranslation("chat");
  const [open, setOpen] = useState(false);
  const title = useId();
  const root = useRef<HTMLElement>(null);
  const tick = useMutation(orpc.tools.tickSetupStep.mutationOptions());
  const signIn = useSignIn("detected" in next && next.detected.kind === "tool-sign-in" ? next.detected.toolId : undefined, runId);
  // With the last step done the bar goes: the keyboard goes on from the message box, not from the top of the page.
  useLayoutEffect(() => {
    const bar = root.current;
    return () => {
      if (bar?.contains(document.activeElement)) bar.parentElement?.querySelector<HTMLTextAreaElement>('textarea[name="input"]')?.focus();
    };
  }, []);

  async function act() {
    if ("asked" in next) {
      if (!tick.isPending) tick.mutate({ runId, stepId: next.asked.id, state: "done" });
      return;
    }
    // What its sign-in asks for besides (a client id) is entered in its row.
    if (next.detected.kind === "tool-sign-in" && (signIn.busy || (await signIn.signIn()) === undefined)) return;
    flushSync(() => setOpen(true));
    const row = rowOf(next.detected);
    const shown = [...(root.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])].find((li) => li.dataset.row === row);
    shown?.focus({ preventScroll: true });
    shown?.scrollIntoView({ block: "start" });
  }

  const step = "asked" in next ? next.asked.title : t(`setup.about.${wordsOf(next.detected)}`, { name: next.detected.name });
  // Only this step's own: the one before may have been done from the list since.
  const refused = "asked" in next && tick.isError && tick.variables.stepId === next.asked.id;
  const error = refused ? errorMessage(tick.error, t("setup.tickFailed")) : signIn.error;
  return (
    <section ref={root} aria-label={t("setup.bar")} className="mx-auto mb-2 max-w-3xl rounded-2xl border border-line bg-surface text-[13px]">
      <Collapsible.Root open={open} onOpenChange={setOpen}>
        <div className="flex min-w-0 items-center gap-2 p-1 pr-2">
          <Collapsible.Trigger className="group flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-xl px-2 text-left hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">
            <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-2">
              <span id={title} className="line-clamp-2 min-w-0 break-words font-medium sm:line-clamp-1 sm:flex-1">
                {t("setup.next", { step })}
              </span>
              <span className="shrink-0 text-muted">{t("setup.count", progress(data))}</span>
            </span>
            <ChevronDown
              size={16}
              aria-hidden
              // Closed, it points at where the list opens.
              className="shrink-0 rotate-180 text-muted motion-safe:transition-transform group-data-[state=open]:rotate-0"
            />
          </Collapsible.Trigger>
          {/* Only a first click counts: the second of a double click would do the step after it. */}
          <Button type="button" size="sm" variant="outline" aria-describedby={title} onClick={(e) => e.detail < 2 && void act()}>
            {t(`setup.do.${"asked" in next ? "asked" : wordsOf(next.detected)}`)}
          </Button>
        </div>
        {error && (
          <p role="alert" className="px-3 pb-2 text-danger">
            {error}
          </p>
        )}
        <Collapsible.Content className="max-h-[50dvh] overflow-y-auto px-3">
          <StepList data={data} runId={runId} mine onDone={onDone} />
        </Collapsible.Content>
      </Collapsible.Root>
    </section>
  );
}
