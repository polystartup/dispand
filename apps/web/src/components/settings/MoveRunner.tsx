import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import type { Runner } from "./HarnessSheet.tsx";
import { FormField } from "./parts.tsx";

/**
 * What still runs on the runner, or waits for it there: the Jobs the person may read, each
 * linking to its run, and for a manager whether others remain (never how many).
 */
export function RunnerWork({ runner }: { runner: Runner }) {
  const { t } = useTranslation("harnesses");
  // While it stops, what each Job waits for changes by the second.
  const { data } = useQuery(orpc.runners.work.queryOptions({ input: { runnerId: runner.id }, refetchInterval: runner.draining ? 5000 : false }));
  if (!data || (!data.work.length && !data.otherWork && !data.tools.length)) return null;
  return (
    <section aria-labelledby="runner-work" className="space-y-2 text-[14px]">
      <h3 id="runner-work" className="text-[13px] font-medium text-muted">
        {t("move.work")}
      </h3>
      <ul className="space-y-1">
        {data.work.map((w) => (
          <li key={w.runId}>
            <Link to="/settings/workflows/runs/$runId" params={{ runId: w.runId }} className="underline">
              {w.agentName ?? t("move.job")}
            </Link>{" "}
            <span className="text-muted">{w.drain && runner.draining ? t(`drain.${w.drain}`) : t(w.live ? "move.live" : "move.waiting")}</span>
          </li>
        ))}
      </ul>
      {data.otherWork && <p className="text-muted">{t("move.otherWork")}</p>}
      {data.tools.length > 0 && <p className="text-muted">{t("move.toolsHere", { names: data.tools.map((tool) => tool.name).join(", ") })}</p>}
    </section>
  );
}

/**
 * A manager moves the runner's harnesses to another runner of the workspace: its agents' next
 * sessions start there, and what still runs here stays until it ends. Asked once, then it says
 * what moved and what to check on the other runner, which it can't see.
 */
export function MoveRunner({ runner }: { runner: Runner }) {
  const { t } = useTranslation("harnesses");
  const runners = useQuery(orpc.runners.list.queryOptions());
  const others = (runners.data ?? []).filter((r) => r.id !== runner.id);
  const [targetId, setTargetId] = useState("");
  // Null until it is first asked, so its button takes the focus back but never as the sheet opens.
  const [confirming, setConfirming] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The runner the harnesses went to: the receipt keeps naming it whatever is picked next.
  const [movedTo, setMovedTo] = useState("");
  const move = useMutation(orpc.runners.move.mutationOptions());
  const target = others.find((r) => r.id === targetId);
  // The runner moved to, kept for a second move of tools left behind (`abandon`: their stuck walks dropped).
  const [movedToId, setMovedToId] = useState("");
  // What the move did: a second move of tools left behind adds what it moved to the first one's receipt.
  const [receipt, setReceipt] = useState<Awaited<ReturnType<typeof move.mutateAsync>> | null>(null);
  if (!others.length) return null;

  async function run(to = targetId, abandon: string[] = []) {
    setError(null);
    try {
      const result = await move.mutateAsync({ runnerId: runner.id, targetId: to, abandon });
      setReceipt((before) =>
        abandon.length && before
          ? {
              harnesses: [...before.harnesses, ...result.harnesses],
              bypass: [...new Set([...before.bypass, ...result.bypass])],
              codex: before.codex || result.codex,
              tools: { moved: [...before.tools.moved, ...result.tools.moved], left: result.tools.left },
            }
          : result,
      );
      setMovedTo(others.find((r) => r.id === to)?.name ?? "");
      setMovedToId(to);
    } catch (e) {
      setError(refusal(e, t("move.failed")));
    }
    setConfirming(false);
  }

  const done = receipt;
  return (
    <section aria-labelledby="runner-move" className="space-y-3 text-[14px]">
      <h3 id="runner-move" className="text-[13px] font-medium text-muted">
        {t("move.title")}
      </h3>
      <p className="text-muted">{t("move.text")}</p>
      <FormField label={t("move.target")} htmlFor="runner-move-target">
        <Select
          value={targetId}
          onValueChange={(v) => {
            setTargetId(v);
            setConfirming(null);
          }}
        >
          <SelectTrigger id="runner-move-target" className="w-full">
            <SelectValue placeholder={t("move.pick")} />
          </SelectTrigger>
          <SelectContent>
            {others.map((r) => (
              <SelectItem key={r.id} value={r.id}>
                {r.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FormField>
      {confirming && target ? (
        <div className="space-y-3 rounded-xl bg-stripe p-4">
          <p>{t("move.confirm", { from: runner.name, to: target.name })}</p>
          <div className="flex gap-2">
            <Button type="button" disabled={move.isPending} onClick={() => void run(targetId)}>
              {t("move.button")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setConfirming(false)}
              // eslint-disable-next-line jsx-a11y/no-autofocus -- the question replaces the button that had the focus
              autoFocus
            >
              {t("move.keep")}
            </Button>
          </div>
        </div>
      ) : (
        <Button
          type="button"
          variant="outline"
          disabled={!target || move.isPending}
          onClick={() => setConfirming(true)}
          // eslint-disable-next-line jsx-a11y/no-autofocus -- the question closed: the focus comes back to its button
          autoFocus={confirming === false}
        >
          {t("move.button")}
        </Button>
      )}
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      {done && (
        <div role="status" className="space-y-1">
          <p>{t("move.moved", { count: done.harnesses.length, to: movedTo })}</p>
          {done.bypass.length > 0 && <p className="text-muted">{t("move.bypass", { names: done.bypass.join(", "), to: movedTo })}</p>}
          {done.codex && <p className="text-muted">{t("move.codex")}</p>}
          {done.tools.moved.map((tool) => (
            <p key={tool.id} className="text-muted">
              {tool.abandoned && `${t("move.abandoned", { name: tool.name })} `}
              {t(tool.polls.length ? "move.toolPolls" : "move.tool", {
                name: tool.name,
                polls: tool.polls.join(", "),
              })}
            </p>
          ))}
          {done.tools.left.map((tool) => (
            <div key={tool.id} className="space-y-1">
              <p className="text-muted">{t("move.toolLeft", { name: tool.name, reasons: tool.reasons.map((r) => t(`move.reason.${r}`)).join(", ") })}</p>
              {/* Only its poll holds it: a walk that can't finish may be dropped, with its waiting items, to move it. */}
              {tool.reasons.length === 1 && tool.reasons[0] === "poll" && (
                <Button type="button" variant="outline" size="sm" disabled={move.isPending} onClick={() => void run(movedToId, [tool.id])}>
                  {t("move.abandon", { name: tool.name })}
                </Button>
              )}
            </div>
          ))}
          <p className="text-muted">{t("move.folders")}</p>
        </div>
      )}
    </section>
  );
}
