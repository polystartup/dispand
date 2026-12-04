import { knownTimezone } from "@dispand/domain/workflows/schedule";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ComponentProps, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { FormField } from "../settings/parts.tsx";
import { Choice } from "./Choice.tsx";
import { amountText, MAX_CENTS, MoneyInput, parseCents } from "./MoneyInput.tsx";
import { useResetDate, type WorkspaceSpending } from "./ThisMonth.tsx";

type Period = "day" | "month";

let zones: string[] | undefined;
/** The time zones this browser knows, for the zone fields' suggestions. */
const timeZones = () => (zones ??= Intl.supportedValuesOf("timeZone"));

/** A time zone field, suggesting the browser's zones. Its field's description and validity pass on to it. */
function ZoneInput({
  value,
  onChange,
  ...props
}: Omit<ComponentProps<typeof Input>, "value" | "onChange"> & { value: string; onChange: (value: string) => void }) {
  const list = useId();
  return (
    <>
      <Input {...props} value={value} maxLength={64} list={list} autoComplete="off" onChange={(e) => onChange(e.target.value)} className="max-w-xs" />
      <datalist id={list}>
        {timeZones().map((z) => (
          <option key={z} value={z} />
        ))}
      </datalist>
    </>
  );
}

/** Reads the workspace's spending and its checkpoint again once a write is done. */
function useSaved() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.spending.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.workspace.checkpoint.key() }),
    ]);
}

/** A checkpoint: a whole number of Jobs, from 1 to 100,000. */
const CHECKPOINT_MAX = 100_000;

/** Asks a manager once for the budget time zone, with the browser's filled in, until one is saved. */
export function TimeZoneAsk() {
  const { t } = useTranslation("spending");
  const [zone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const saved = useSaved();
  const save = useMutation({ mutationFn: () => api.spending.setTimeZone({ timeZone: zone.trim() }), onSuccess: saved });
  const known = knownTimezone(zone.trim());
  return (
    <section aria-labelledby="spending-zone-ask" className="rounded-2xl bg-surface px-5 py-4 shadow-card">
      <h2 id="spending-zone-ask" className="text-[17px] font-medium tracking-tight">
        {t("zone.title")}
      </h2>
      <p className="mb-3 text-[13px] text-muted">{t("zone.text")}</p>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (known) save.mutate();
        }}
      >
        <FormField label={t("workspace.timeZone")} htmlFor="spending-zone-asked" error={known ? undefined : t("workspace.unknownZone")}>
          <ZoneInput id="spending-zone-asked" value={zone} onChange={setZone} />
        </FormField>
        <Button type="submit" disabled={!known || save.isPending}>
          {t("zone.save")}
        </Button>
        {save.error && (
          <p role="alert" className="w-full text-[13px] text-danger">
            {save.error.message}
          </p>
        )}
      </form>
    </section>
  );
}

/** The workspace's own limits: a form for its managers, text for its members. */
export function ThisWorkspace({ spending, manages }: { spending: WorkspaceSpending; manages: boolean }) {
  const { t } = useTranslation(["spending", "harnesses"]);
  const format = useFormat();
  // Here, not in the form, which starts again from what was saved, a part of it too.
  const [outcome, setOutcome] = useState<Outcome>(null);
  // The checkpoint, moved here from Harnesses with its words: how many Jobs of one cause go before the Inbox asks.
  const checkpoint = useQuery(orpc.workspace.checkpoint.queryOptions()).data?.checkpoint;
  return (
    <section aria-labelledby="spending-workspace" className="rounded-2xl bg-surface px-5 py-4 shadow-card">
      <h2 id="spending-workspace" className="mb-3 text-[17px] font-medium tracking-tight">
        {t("workspace.title")}
      </h2>
      {manages ? (
        <>
          {/* Saved values in its key: once saved, or changed elsewhere, the form starts again from them. */}
          <LimitsForm
            key={JSON.stringify([spending.budget, spending.jobLimitCents, spending.stem, spending.timeZone, checkpoint])}
            spending={spending}
            checkpoint={checkpoint}
            onOutcome={setOutcome}
          />
          <p role="status" className="mt-2 text-[13px] text-muted">
            {outcome?.saved ? t("workspace.saved") : ""}
          </p>
          {outcome?.error && (
            <p role="alert" className="text-[13px] text-danger">
              {outcome.error}
            </p>
          )}
        </>
      ) : (
        <>
          <dl className="space-y-3 text-[14px]">
            {(
              [
                [t("workspace.budget"), spending.budget ? format.money.limit(spending.budget.cents) : t("workspace.none")],
                [t("workspace.jobLimit"), format.money.limit(spending.jobLimitCents)],
                [t("workspace.stem"), t(`workspace.stemValue_${spending.stem.period}`, { amount: format.money.limit(spending.stem.cents) })],
                [t("workspace.timeZone"), spending.timeZone],
                ...(checkpoint === undefined
                  ? []
                  : [[t("harnesses:checkpoint.title"), t("workspace.checkpointValue", { jobs: format.number(checkpoint) })] as const]),
              ] as const
            ).map(([label, value]) => (
              <div key={label}>
                <dt className="text-[13px] font-medium text-muted">{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-4 text-[13px] text-muted">{t("workspace.managersChange")}</p>
        </>
      )}
    </section>
  );
}

/** How the last save ended: saved, or refused with why (some of it may be saved). */
type Outcome = { saved: true; error?: undefined } | { saved?: undefined; error: string } | null;

/** `onOutcome(null)` as a save starts, then how it ended. `checkpoint`: none until it is read. */
function LimitsForm({
  spending,
  checkpoint,
  onOutcome,
}: {
  spending: WorkspaceSpending;
  checkpoint: number | undefined;
  onOutcome: (outcome: Outcome) => void;
}) {
  const { t, i18n } = useTranslation(["spending", "harnesses"]);
  const format = useFormat();
  const resetDate = useResetDate();
  const text = (cents: number) => amountText(cents, i18n.language);
  const [budgetOn, setBudgetOn] = useState(spending.budget !== null);
  const [budget, setBudget] = useState(text(spending.budget?.cents ?? 5000));
  const [jobLimit, setJobLimit] = useState(text(spending.jobLimitCents));
  const [stemPeriod, setStemPeriod] = useState<Period>(spending.stem.period);
  const [stem, setStem] = useState(text(spending.stem.cents));
  const [zone, setZone] = useState(spending.timeZone);
  const [jobs, setJobs] = useState(String(checkpoint ?? ""));

  const cents = { budget: parseCents(budget), jobLimit: parseCents(jobLimit), stem: parseCents(stem) };
  const invalid = t("workspace.invalidAmount", { max: format.money.limit(MAX_CENTS) });
  const zoneKnown = knownTimezone(zone.trim());
  const n = Number(jobs);
  const checkpointValid = checkpoint === undefined || (jobs.trim() !== "" && Number.isInteger(n) && n >= 1 && n <= CHECKPOINT_MAX);
  const valid = (!budgetOn || cents.budget !== null) && cents.jobLimit !== null && cents.stem !== null && zoneKnown && checkpointValid;
  const newBudget = budgetOn ? cents.budget : null;
  const changed = {
    budget: newBudget !== (spending.budget?.cents ?? null) || (spending.budget === null) !== !budgetOn,
    jobLimit: cents.jobLimit !== spending.jobLimitCents,
    stem: cents.stem !== spending.stem.cents || stemPeriod !== spending.stem.period,
    zone: zone.trim() !== spending.timeZone,
    checkpoint: checkpoint !== undefined && n !== checkpoint,
  };
  // Lowered to what was spent this month or below: said before it is saved, as its work pauses at once (reached is spent ≥ limit).
  const lowered = newBudget !== null && newBudget * 10_000 <= spending.month.spentMicros && newBudget < (spending.budget?.cents ?? Infinity);

  const saved = useSaved();
  const save = useMutation({
    // Sent together, in one tick: each call names the workspace the tab is in as it is saved
    // (`lib/api.ts` reads it per call), never one the tab switched to while an earlier call ran.
    // Each settles before the form reads them again, a refused one too.
    mutationFn: async () => {
      const results = await Promise.allSettled([
        changed.budget && api.spending.setBudget({ scope: "workspace", cents: newBudget }),
        changed.jobLimit && api.spending.setJobLimit({ scope: "workspace", cents: cents.jobLimit! }),
        changed.stem && api.spending.setBudget({ scope: "stem", period: stemPeriod, cents: cents.stem! }),
        changed.zone && api.spending.setTimeZone({ timeZone: zone.trim() }),
        changed.checkpoint && api.workspace.setCheckpoint({ checkpoint: n }),
      ]);
      const refused = results.find((r) => r.status === "rejected");
      if (refused) throw refused.reason;
    },
    onMutate: () => onOutcome(null),
    onSuccess: () => onOutcome({ saved: true }),
    onError: (error) => onOutcome({ error: error.message }),
    onSettled: saved,
  });

  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) save.mutate();
      }}
    >
      <FormField
        label={t("workspace.budget")}
        htmlFor="spending-budget"
        hint={t("workspace.budgetHint")}
        error={budgetOn && cents.budget === null ? invalid : undefined}
      >
        <Choice
          label={t("workspace.budget")}
          value={budgetOn ? "month" : "none"}
          options={[
            { value: "month", label: t("workspace.perMonth") },
            { value: "none", label: t("workspace.none") },
          ]}
          onChange={(v) => setBudgetOn(v === "month")}
        />
        <MoneyInput id="spending-budget" value={budget} onChange={setBudget} disabled={!budgetOn} />
      </FormField>
      {lowered && (
        <p role="status" className="text-[13px] text-danger">
          {t("workspace.lowered", {
            spent: format.money.spend(spending.month.spentMicros),
            limit: format.money.limit(newBudget),
            date: resetDate(spending.month.end, spending.timeZone),
          })}
        </p>
      )}
      <FormField
        label={t("workspace.jobLimit")}
        htmlFor="spending-job-limit"
        hint={t("workspace.jobLimitHint")}
        error={cents.jobLimit === null ? invalid : undefined}
      >
        <MoneyInput id="spending-job-limit" value={jobLimit} onChange={setJobLimit} />
      </FormField>
      <FormField label={t("workspace.stem")} htmlFor="spending-stem" hint={t("workspace.stemHint")} error={cents.stem === null ? invalid : undefined}>
        <Choice
          label={t("workspace.stem")}
          value={stemPeriod}
          options={[
            { value: "day", label: t("workspace.perDay") },
            { value: "month", label: t("workspace.perMonth") },
          ]}
          onChange={setStemPeriod}
        />
        <MoneyInput id="spending-stem" value={stem} onChange={setStem} />
      </FormField>
      <FormField
        label={t("workspace.timeZone")}
        htmlFor="spending-zone"
        hint={t("workspace.timeZoneHint")}
        error={zoneKnown ? undefined : t("workspace.unknownZone")}
      >
        <ZoneInput id="spending-zone" value={zone} onChange={setZone} />
      </FormField>
      {checkpoint !== undefined && (
        <FormField
          label={t("harnesses:checkpoint.title")}
          htmlFor="spending-checkpoint"
          hint={t("harnesses:checkpoint.text")}
          error={checkpointValid ? undefined : t("harnesses:checkpoint.range", { min: format.number(1), max: format.number(CHECKPOINT_MAX) })}
        >
          <div className="flex items-center gap-2">
            <span className="text-[13px] text-muted">{t("harnesses:checkpoint.before")}</span>
            <Input
              id="spending-checkpoint"
              type="number"
              min={1}
              max={CHECKPOINT_MAX}
              value={jobs}
              onChange={(e) => setJobs(e.target.value)}
              className="w-28"
            />
            <span className="text-[13px] text-muted">{t("harnesses:checkpoint.after")}</span>
          </div>
        </FormField>
      )}
      <Button type="submit" disabled={!valid || !Object.values(changed).some(Boolean) || save.isPending}>
        {t("workspace.save")}
      </Button>
    </form>
  );
}
