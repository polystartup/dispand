import { useAuiState } from "@assistant-ui/react";
import { type NextStep, nextStep } from "@dispand/domain/platform/setup-next";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useLayoutEffect } from "react";
import { useTranslation } from "react-i18next";
import { SETUP_TOOL } from "../../lib/assistant-runtime.ts";
import { useConversationPerson } from "./reader.ts";
import { useNextStep } from "./SetupNext.tsx";
import { type Setup, setupOf, StepList, useManages } from "./SetupPart.tsx";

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

function Bar({ data, runId, next, onDone }: { data: Setup; runId: string; next: NextStep; onDone: () => void }) {
  const { t } = useTranslation("chat");
  const { root, open, setOpen, titleId, words, count, error, button } = useNextStep(data, runId, next);
  // With the last step done the bar goes: the keyboard goes on from the message box, not from the top of the page.
  useLayoutEffect(() => {
    const bar = root.current;
    return () => {
      if (bar?.contains(document.activeElement)) bar.parentElement?.querySelector<HTMLTextAreaElement>('textarea[name="input"]')?.focus();
    };
  }, [root]);
  return (
    <section ref={root} aria-label={t("setup.bar")} className="mx-auto mb-2 max-w-[50rem] rounded-2xl bg-paper shadow-card text-[13px]">
      <Collapsible.Root open={open} onOpenChange={setOpen}>
        <div className="flex min-w-0 items-center gap-2 p-1 pr-2">
          <Collapsible.Trigger className="group flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-xl px-2 text-left hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">
            <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-2">
              <span id={titleId} className="line-clamp-2 min-w-0 break-words font-medium sm:line-clamp-1 sm:flex-1">
                {words}
              </span>
              <span className="shrink-0 text-muted">{count}</span>
            </span>
            <ChevronDown
              size={16}
              aria-hidden
              // Closed, it points at where the list opens.
              className="shrink-0 rotate-180 text-muted motion-safe:transition-transform group-data-[state=open]:rotate-0"
            />
          </Collapsible.Trigger>
          {button}
        </div>
        {error && (
          <p role="alert" className="px-3 pb-2 text-danger">
            {error}
          </p>
        )}
        <Collapsible.Content className="max-h-[50dvh] overflow-y-auto px-3">
          <StepList where="bar" data={data} runId={runId} mine onDone={onDone} />
        </Collapsible.Content>
      </Collapsible.Root>
    </section>
  );
}
