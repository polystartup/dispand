import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { FormField } from "../settings/parts.tsx";

/** A schedule's owner and key as the server gives them (an agent's schedule trigger, a workflow's schedule); null for a new one. */
export type Ownership = { owner?: { name: string; you: boolean } | null; workspaceKey?: boolean; changedBy?: { name: string; at: Date } | null };
/** Your subscription, its owner's (someone else's), or the workspace's model key. */
export type RunsOnChoice = "mine" | "owner" | "key";

/** Whether the caller has a subscription enrolled in this workspace, on any runner. */
export function useEnrolled(): boolean {
  const subscriptions = useQuery(orpc.runners.subscriptions.queryOptions());
  return !!subscriptions.data?.some((e) => e.mine);
}

/**
 * What the field shows first: what it runs on now. A new one, or one whose owner left (saved, it becomes yours), your subscription
 * when you have one.
 */
export function firstChoice(current: Ownership | null, enrolled: boolean): RunsOnChoice {
  if (current?.workspaceKey) return "key";
  if (current?.owner) return current.owner.you ? "mine" : "owner";
  return enrolled ? "mine" : "key";
}

/**
 * What a save asks of the server for this choice (`takeOver`, `workspaceKey`), nothing when it changes nothing. Your subscription on
 * someone else's schedule takes it over; `takeOver` alone ("Make it mine") keeps its key as it is.
 */
export function ownershipAsk(current: Ownership | null, choice: RunsOnChoice, takeOver: boolean, enrolled: boolean) {
  if (!current) return choice === "key" && enrolled ? { workspaceKey: true } : {};
  // Ownerless, a save makes it the saver's already (`ownershipAfter`): no take-over to send.
  const ask: { takeOver?: true; workspaceKey?: boolean } = takeOver || (choice === "mine" && current.owner && !current.owner.you) ? { takeOver: true } : {};
  // Ownerless and with no subscription of yours, it runs on the key already: nothing to pin.
  if (choice === "key" && !current.workspaceKey && (enrolled || current.owner)) ask.workspaceKey = true;
  if (choice === "mine" && current.workspaceKey) ask.workspaceKey = false;
  return ask;
}

/**
 * A schedule's "Runs on": your subscription (only with one enrolled, or when it is already yours), its owner's when it is someone
 * else's, or the workspace's model key. Someone else's is never offered back once it left it. Says what picking yours does on
 * someone else's schedule before it is saved, and who changed it last when that isn't its owner.
 */
export function RunsOn({
  id,
  current,
  choice,
  onChoice,
}: {
  id: string;
  current: Ownership | null;
  choice: RunsOnChoice;
  onChoice: (choice: RunsOnChoice) => void;
}) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const enrolled = useEnrolled();
  const owner = current?.owner;
  const theirs = !!owner && !owner.you;
  const options: RunsOnChoice[] = [
    ...(enrolled || firstChoice(current, enrolled) === "mine" ? (["mine"] as const) : []),
    ...(current && theirs && !current.workspaceKey ? (["owner"] as const) : []),
    "key",
  ];
  const hint =
    choice === "mine" && theirs
      ? t("runsOn.takesOver", { name: owner.name })
      : choice === "owner"
        ? t("runsOn.ownerHint", { name: owner!.name })
        : choice === "key"
          ? enrolled || current
            ? t("runsOn.keyHint")
            : t("runsOn.enroll")
          : t("runsOn.mineHint");
  return (
    <div className="space-y-1.5">
      <FormField label={t("runsOn.label")} htmlFor={id} hint={hint}>
        <Select value={choice} onValueChange={(v) => onChoice(v as RunsOnChoice)}>
          <SelectTrigger id={id} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {options.map((o) => (
              <SelectItem key={o} value={o}>
                {o === "owner" ? t("runsOn.owner", { name: owner!.name }) : t(`runsOn.${o}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FormField>
      {current?.changedBy && (
        <p className="text-[12px] text-faint">{t("runsOn.changedBy", { name: current.changedBy.name, when: format.dateTime(current.changedBy.at) })}</p>
      )}
    </div>
  );
}

/**
 * A workflow's schedule, which saves itself as it is edited: whose its runs are (with "Make it mine" by someone else's name) and
 * "Runs on", each applied with its own button once picked, so what picking your subscription does is read before it is done.
 */
export function ScheduleOwnership({
  current,
  onApply,
  busy,
  failed,
}: {
  current: Ownership;
  onApply: (ask: { takeOver?: true; workspaceKey?: boolean }) => void;
  busy: boolean;
  failed: boolean;
}) {
  const { t } = useTranslation("agents");
  const enrolled = useEnrolled();
  const [picked, setPicked] = useState<RunsOnChoice | null>(null);
  const choice = picked ?? firstChoice(current, enrolled);
  const ask = ownershipAsk(current, choice, false, enrolled);
  const owner = current.owner;
  return (
    <div className="space-y-3">
      <p className="text-[13px] text-muted">
        {owner?.you ? t("schedule.yours") : owner ? t("schedule.theirs", { name: owner.name }) : t("schedule.nobody")}{" "}
        {/* Its owner left: a workflow's schedule has no Save of its own to make it the saver's. */}
        {!owner?.you && (
          <Button type="button" variant="link" className="h-auto p-0 text-[13px]" disabled={busy} onClick={() => onApply({ takeOver: true })}>
            {t("recipient.makeMine")}
          </Button>
        )}
      </p>
      <RunsOn id="schedule-runs-on" current={current} choice={choice} onChoice={setPicked} />
      {Object.keys(ask).length > 0 && (
        <Button type="button" variant="secondary" disabled={busy} onClick={() => onApply(ask)}>
          {t("schedule.apply")}
        </Button>
      )}
      {failed && (
        <p role="alert" className="text-[13px] text-danger">
          {t("schedule.failed")}
        </p>
      )}
    </div>
  );
}
