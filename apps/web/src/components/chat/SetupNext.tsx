import type { NextStep } from "@dispand/domain/platform/setup-next";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { startsSharing } from "../settings/OwnAccount.tsx";
import { errorMessage } from "../settings/ToolSheet.tsx";
import { progress, rowOf, type Setup, useSignIn, wordsOf } from "./SetupPart.tsx";

/**
 * The next step of conversation `runId`'s setup, for the bar above its message box and its entry in the Inbox: its words,
 * its action (`button`), and whether the whole list is `open` (inside `root`), where an action that needs more than a click goes on.
 */
export function useNextStep(data: Setup, runId: string, next: NextStep) {
  const { t } = useTranslation("chat");
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLElement>(null);
  const titleId = useId();
  const tick = useMutation(orpc.tools.tickSetupStep.mutationOptions());
  const toSignIn = "detected" in next && next.detected.kind === "tool-sign-in" ? next.detected.toolId : undefined;
  const signIn = useSignIn(toSignIn, runId, "bar");
  const tool = useQuery({ ...orpc.tools.get.queryOptions({ input: { id: toSignIn ?? "" } }), enabled: toSignIn !== undefined }).data;

  async function act() {
    // A manager's step is sent from its row, to the manager picked there: nobody ticks it.
    if ("asked" in next && !next.asked.manager) {
      if (!tick.isPending) tick.mutate({ runId, stepId: next.asked.id, state: "done" });
      return;
    }
    // Its row asks whose account it is, or says that it becomes shared or whom to ask, before a sign-in: the list opens on it. So it does
    // once refused, which says why and asks for what else it needs (a client id).
    const asks = !tool || startsSharing(tool) || tool.askToSignIn;
    if (toSignIn && !asks && (signIn.busy || (await signIn.signIn()) === undefined)) return;
    flushSync(() => setOpen(true));
    const row = "asked" in next ? `manager:${next.asked.id}` : rowOf(next.detected);
    const shown = [...(root.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])].find((li) => li.dataset.row === row);
    shown?.focus({ preventScroll: true });
    shown?.scrollIntoView({ block: "start" });
  }

  const step = "asked" in next ? next.asked.title : t(`setup.about.${wordsOf(next.detected)}`, { name: next.detected.name });
  // Only this step's own: the one before may have been done from the list since.
  const refused = "asked" in next && tick.isError && tick.variables.stepId === next.asked.id;
  return {
    root,
    open,
    setOpen,
    titleId,
    words: t("setup.next", { step }),
    count: t("setup.count", progress(data)),
    // A sign-in's refusal is said in its row, open below.
    error: refused ? errorMessage(tick.error, t("setup.tickFailed")) : undefined,
    button: (
      // Only a first click counts: the second of a double click would do the step after it.
      <Button type="button" size="sm" variant="outline" aria-describedby={titleId} onClick={(e) => e.detail < 2 && void act()}>
        {t(`setup.do.${"asked" in next ? (next.asked.manager ? "manager" : "asked") : wordsOf(next.detected)}`)}
      </Button>
    ),
  };
}
