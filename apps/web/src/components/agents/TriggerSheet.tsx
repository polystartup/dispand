import { openToAll, ownersAlone } from "@dispand/domain/access/settings";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RadioGroup } from "radix-ui";
import { type Ref, useRef, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { DeleteTrigger } from "./DeleteTrigger.tsx";
import { DropWaiting } from "./DropWaiting.tsx";
import { SaveButton } from "@/components/ui/save";
import { ViewOnly } from "../access/ViewOnly.tsx";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Overridden } from "../settings/Overridden.tsx";
import { SpendingLimits } from "../settings/AgentSpending.tsx";
import { StemMarks } from "../settings/StemMarks.tsx";
import { Textarea } from "@/components/ui/textarea";
import { type api, orpc } from "../../lib/api.ts";
import { useCan } from "../../lib/can.ts";
import { refusal } from "../../lib/refusal.ts";
import { useScheduleTimezone } from "../../lib/timezone.ts";
import { FormField, focusOnMount } from "../settings/parts.tsx";
import { ScheduleTriggerPanel } from "../workflow/panels/ScheduleTriggerPanel.tsx";
import { type PollForm, PollTriggerPanel } from "./PollTriggerPanel.tsx";
import { type ChangeConfig, PrimitiveTriggerPanel } from "./PrimitiveTriggerPanel.tsx";
import { TryChange, TryTrigger } from "./TryTrigger.tsx";
import { type Access, accountsShown, Drops, isYours, TriggerAccess, usePrivateTools } from "./TriggerAccess.tsx";
import { TriggerItemAccess } from "../access/KindNotes.tsx";
import { type DoneWhen, doneWhenOf, DoneWhenPanel } from "./DoneWhenPanel.tsx";
import { useEventList } from "./WebhookEvents.tsx";
import { FilterFields, useFilterFields } from "./FilterFields.tsx";
import { WebhookTriggerPanel } from "./WebhookTriggerPanel.tsx";
import { firstChoice, type Ownership, ownershipAsk, RunsOn, type RunsOnChoice, useEnrolled } from "./RunsOn.tsx";
import type { Trigger } from "./TriggerList.tsx";
import { Switch } from "@/components/ui/switch";

type Starts = "chat" | "button" | "schedule" | "change" | "poll" | "webhook";
const STARTS: Starts[] = ["chat", "button", "schedule", "change", "poll", "webhook"];

/** What a trigger's kind lets it become: a manual one moves between chat and button only. */
const KINDS: Record<string, Starts[]> = { manual: ["chat", "button"], schedule: ["schedule"], primitive: ["change"], poll: ["poll"], webhook: ["webhook"] };

type Config = Trigger["config"];
const startsOf = (config?: Config, tableId?: string): Starts =>
  !config ? (tableId ? "change" : "chat") : config.kind === "manual" ? config.placement : config.kind === "primitive" ? "change" : config.kind;
const pollOf = (config?: Config): PollForm =>
  config?.kind === "poll"
    ? // Its fields agents may filter on are the sheet's own field (`useFilterFields`).
      (({ filterFields: _filterFields, ...poll }) => ({ ...poll, arguments: JSON.stringify(poll.arguments, null, 2) }))(config)
    : { toolId: "", action: "", arguments: "{}", itemsPath: "", idPath: "id", interval: 300 };
const changeOf = (config?: Config, tableId?: string): ChangeConfig =>
  config?.kind === "primitive" ? config : { tableId: tableId ?? "", operations: ["updated"] };
const scheduleOf = (config?: Config) => (config?.kind === "schedule" ? { cron: config.cron, timezone: config.timezone } : { cron: "0 9 * * *", timezone: "" });

type Props = {
  agentId: string;
  /** The trigger being edited; absent when creating. */
  trigger?: Trigger;
  /** A new trigger's table: it starts on Table change, this table chosen (from the table's Triggers tab). */
  tableId?: string;
  onClose: () => void;
};

const segment =
  "min-h-11 rounded-lg py-1.5 text-[13px] font-medium transition text-muted hover:text-fg data-[state=checked]:bg-surface data-[state=checked]:text-fg data-[state=checked]:shadow-card";

type Source = { toolId: string; action: string; arguments?: unknown; itemsPath?: string | undefined; idPath: string };
/** A trigger's settings as typed: a poll's arguments may still be text. */
type Edited =
  | ({ kind: "poll" } & Source)
  | ({ kind: "primitive" } & ChangeConfig)
  | { kind: "schedule"; cron: string; timezone: string }
  | { kind: "webhook"; events?: string[] | undefined }
  | { kind: "manual" };

/** What a poll reads, as text to compare: its tool, action, arguments and paths. Arguments that aren't JSON yet stay as typed. */
function sourceOf({ toolId, action, arguments: args, itemsPath = "", idPath }: Source): string {
  let given = args;
  try {
    if (typeof args === "string") given = JSON.parse(args || "{}");
  } catch {
    // As typed.
  }
  return JSON.stringify([toolId, action, given, itemsPath, idPath]);
}

/** Whether a table-change trigger may no longer watch a change it watched before. */
const watchesLess = (from: ChangeConfig, to: ChangeConfig) =>
  // A Take next list's waiting rows go as it leaves Take next or its table, whatever else changes (`wouldDrop`); entering
  // Take next, every change waiting goes, as a list watches no change one by one.
  from.take ? !to.take || from.tableId !== to.tableId : !!to.take || watchesLessEach(from, to);
const watchesLessEach = (from: ChangeConfig, to: ChangeConfig) =>
  from.tableId !== to.tableId ||
  from.operations.some((op) => !to.operations.includes(op)) ||
  (from.operations.includes("updated") && !!to.fields && (!from.fields || from.fields.some((f) => !to.fields!.includes(f))));

/** Whether a webhook's event list may leave out a delivery the one before took. None: every event is taken. */
const takesLess = (from: string[] = [], to: string[] = []) => to.length > 0 && (from.length === 0 || from.some((name) => !to.includes(name)));

/** What waits on a trigger on hold, a schedule's missed run included; undefined when it isn't on hold. */
function waitingOn(trigger: Trigger | undefined): number | undefined {
  if (!trigger?.heldAt || !trigger.enabled) return undefined;
  if (trigger.kind === "schedule") return trigger.nextFireAt && trigger.nextFireAt.getTime() <= Date.now() ? 1 : 0;
  return trigger.waiting ?? 0;
}

/** How many wait when saving `config` on a trigger on hold may drop them; undefined when it drops none. */
function dropsOf(trigger: Trigger | undefined, config: Edited | undefined): number | undefined {
  const saved = trigger?.config;
  const drops =
    saved?.kind === "poll" && config?.kind === "poll"
      ? sourceOf(saved) !== sourceOf(config)
      : saved?.kind === "primitive" && config?.kind === "primitive"
        ? watchesLess(saved, config)
        : saved?.kind === "webhook" && config?.kind === "webhook"
          ? takesLess(saved.events, config.events)
          : saved?.kind === "schedule" && config?.kind === "schedule" && (saved.cron !== config.cron || saved.timezone !== config.timezone);
  return drops ? waitingOn(trigger) : undefined;
}

/** What waits on a trigger on hold and goes with its former settings, said before the save that drops it. */
function DropsWaiting({ trigger, config }: { trigger?: Trigger; config: Edited }) {
  const { t } = useTranslation("agents");
  const count = dropsOf(trigger, config);
  if (!count) return null;
  return (
    <p role="status" className="text-[13px] text-danger">
      {config.kind === "schedule"
        ? t("sheet.dropsMissedRun")
        : config.kind === "primitive"
          ? t("sheet.dropsChanges", { count })
          : config.kind === "webhook"
            ? t("sheet.dropsDeliveries", { count })
            : t("sheet.dropsWaiting", { count })}
    </p>
  );
}

type Change = Parameters<typeof api.triggers.update>[0];

/** Saves an edited trigger. A save that drops what waits on one on hold sends how many it said wait; one that turns it off asks first when some do (`dialog`). */
function useSave(trigger: Trigger | undefined, onSuccess: () => void) {
  const update = useMutation(orpc.triggers.update.mutationOptions({ onSuccess }));
  const [asking, setAsking] = useState<Change | null>(null);
  const waiting = trigger?.waiting ?? 0;
  const save = (change: Change) => {
    const off = !!trigger?.heldAt && trigger.enabled && change.enabled === false;
    const expected = off ? waiting : dropsOf(trigger, change.config);
    // A Take next list's rows wait through its being off: turning it off drops none of them.
    const list = trigger?.config.kind === "primitive" && !!trigger.config.take;
    if (off && waiting > 0 && !list) setAsking(change);
    else update.mutate(expected === undefined ? change : { ...change, expected });
  };
  const keep = () => {
    setAsking(null);
    update.reset();
  };
  const dialog = asking && (
    <DropWaiting
      turnOff
      count={waiting}
      error={update.error?.message}
      busy={update.isPending}
      onKeep={keep}
      onConfirm={() => update.mutate({ ...asking, expected: waiting })}
    />
  );
  return { save, dialog, isPending: update.isPending, error: update.error };
}

/** On a plugin's trigger: whose it is, the way back to the plugin's values, and what an update changed that its owner had too. */
function PluginPart({
  trigger,
  plugin,
  labels,
  onTaken,
}: {
  trigger: Trigger;
  plugin: string;
  labels: Record<string, string>;
  /** `field` took the plugin's value, which the form shows from now on. */
  onTaken: (field: string) => void;
}) {
  const { t } = useTranslation("agents");
  const [askingReset, setAskingReset] = useState(false);
  const reset = useMutation(
    orpc.plugins.resetOverride.mutationOptions({
      onSuccess: (_done, { field }) => {
        setAskingReset(false);
        onTaken(field);
      },
    }),
  );
  const waiting = waitingOn(trigger);
  // The plugin's settings aren't known here, so any reset of them counts as dropping what waits.
  const resetField = (field: string) =>
    reset.mutate({ kind: "trigger", id: trigger.id, field, ...(field === "config" && waiting !== undefined ? { expected: waiting } : {}) });
  const resetError = reset.error && refusal(reset.error, t("sheet.resetFailed"), ["CONFLICT"]);
  return (
    <div className="px-6">
      <Overridden
        plugin={plugin}
        overridden={trigger.overridden}
        labels={labels}
        busy={reset.isPending}
        onReset={(field) => (field === "config" && waiting ? setAskingReset(true) : resetField(field))}
      />
      <StemMarks
        kind="trigger"
        id={trigger.id}
        labels={labels}
        drops={(field, value) => (field === "config" ? dropsOf(trigger, value as Trigger["config"]) : undefined)}
        onTaken={onTaken}
      />
      {resetError && !askingReset && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {resetError}
        </p>
      )}
      {askingReset && (
        <DropWaiting
          count={waiting ?? 0}
          error={resetError ?? undefined}
          busy={reset.isPending}
          onKeep={() => {
            setAskingReset(false);
            reset.reset();
          }}
          onConfirm={() => resetField("config")}
        />
      )}
    </div>
  );
}

/** On Stem, for someone without Change workspace settings: a trigger they make or keep is theirs alone (`refuseStemTrigger`). */
function useOwnOnStem(agentId: string): boolean {
  const agent = useQuery(orpc.agents.get.queryOptions({ input: { id: agentId } }));
  const settings = useCan("settings");
  return agent.data?.builtIn === "assistant" && !settings;
}

/** Creates or edits one of an agent's triggers. A trigger keeps its kind: manual (chat or button), schedule or table change. Mount it only while open. */
export function TriggerSheet({ agentId, trigger: given, tableId, onClose }: Props) {
  const { t } = useTranslation("agents");
  const done = () => onClose();
  // A webhook trigger just created stays open, on its URL: it is shown once.
  const [created, setCreated] = useState<Trigger | undefined>(undefined);
  // Read again once its signature check is saved: what the sheet offers follows it.
  const read = useQuery({ ...orpc.triggers.get.queryOptions({ input: { id: created?.id ?? "" } }), enabled: !!created });
  const trigger = given ?? read.data ?? created;
  const create = useMutation(orpc.triggers.create.mutationOptions({ onSuccess: (made) => (made.config.kind === "webhook" ? setCreated(made) : done()) }));
  const update = useSave(trigger, done);
  const [deleting, setDeleting] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const [name, setName] = useState(trigger?.name ?? "");
  const [instructions, setInstructions] = useState(trigger?.instructions ?? "");
  const [starts, setStarts] = useState(startsOf(trigger?.config, tableId));
  const [poll, setPoll] = useState(pollOf(trigger?.config));
  const [change, setChange] = useState(changeOf(trigger?.config, tableId));
  const events = useEventList(trigger?.config);
  const filterFields = useFilterFields(trigger?.config);
  const [rateCap, setRateCap] = useState(trigger?.rateCap ?? 60);
  const zone = useScheduleTimezone();
  // A new one's zone is taken when Schedule is picked, and kept from then on.
  const [schedule, setSchedule] = useState(scheduleOf(trigger?.config));
  function pickStart(s: Starts) {
    if (s === "schedule" && !schedule.timezone && zone) setSchedule({ ...schedule, timezone: zone });
    setStarts(s);
  }
  const [oneAtATime, setOneAtATime] = useState(trigger?.concurrency === "one-at-a-time");
  // Counts the configurations taken from the plugin: the schedule panel holds what is typed in it, and starts again.
  const [configsTaken, setConfigsTaken] = useState(0);
  const queryClient = useQueryClient();
  /** `field` went back to its plugin's value: the sheet takes it from the trigger just read again, and keeps the rest of what is typed. */
  function takePlugins(field: string) {
    const saved = queryClient.getQueryData(orpc.triggers.list.queryKey({ input: { agentId } }))?.find((row) => row.id === trigger?.id);
    if (!saved) return done();
    if (field === "name") setName(saved.name);
    if (field === "instructions") setInstructions(saved.instructions);
    if (field === "concurrency") setOneAtATime(saved.concurrency === "one-at-a-time");
    if (field === "rateCap") setRateCap(saved.rateCap ?? 60);
    if (field !== "config") return;
    setStarts(startsOf(saved.config));
    setPoll(pollOf(saved.config));
    setChange(changeOf(saved.config));
    setSchedule(scheduleOf(saved.config));
    setConfigsTaken((n) => n + 1);
  }
  // Whose it is and what a trigger that starts by itself runs on: changed only by these explicit choices, never by saving.
  const followsOwner = starts === "schedule" || starts === "change" || starts === "poll" || starts === "webhook";
  const enrolled = useEnrolled();
  const current: Ownership | null =
    trigger && "owner" in trigger ? { owner: trigger.owner, workspaceKey: trigger.workspaceKey, changedBy: trigger.changedBy } : null;
  const [picked, setPicked] = useState<RunsOnChoice | null>(null);
  const runsOn = picked ?? firstChoice(current, enrolled);
  const [takeOver, setTakeOver] = useState(false);
  const theirs = !!current?.owner && !current.owner.you;
  // A choice "Make it mine" made, which "Keep it theirs" undoes; one picked by hand stays.
  const [pickedByTakeOver, setPickedByTakeOver] = useState(false);
  const takingOver = takeOver || (runsOn === "mine" && theirs);
  // Taking it over and "Runs on" say the same: keeping it theirs undoes picking yours, and making it yours leaves their subscription.
  const takeItOver = (on: boolean) => {
    setTakeOver(on);
    if (!on && theirs && (runsOn === "mine" || pickedByTakeOver)) setPicked(null);
    setPickedByTakeOver(on && followsOwner && runsOn === "owner");
    if (on && followsOwner && runsOn === "owner") setPicked(enrolled ? "mine" : "key");
  };
  const pick = (choice: RunsOnChoice) => {
    setPicked(choice);
    setPickedByTakeOver(false);
    if (choice === "owner") setTakeOver(false);
  };
  const [switched, setEnabled] = useState<boolean | null>(null); // until switched, as the trigger is: one made off stays off
  // Off until its person accepts their invitation, unless it is taken over.
  const enabled = (switched ?? trigger?.enabled ?? true) && (takingOver || !trigger?.waitsFor);
  const [doneWhen, setDoneWhen] = useState<DoneWhen | null>(trigger?.doneWhen ?? null);
  // The table whose row starts a Job: a Table change's, of rows that aren't deleted.
  const rowTableId = starts === "change" && change.tableId && change.tableId !== "job" && !change.operations.includes("deleted") ? change.tableId : null;
  // Who has access: asked only of a trigger that uses a private account, or that stayed private as its agent was opened, and sent only once chosen.
  const polls = starts === "poll" && poll.toolId ? poll.toolId : undefined;
  const { used, polled, opened } = usePrivateTools(agentId, polls, starts === "chat");
  const [picksAccess, setAccess] = useState<Access | null>(null);
  const ownOnStem = useOwnOnStem(agentId);
  const asksAccess = used.length > 0 || (opened && ownersAlone({ access: trigger?.access ?? "" }));
  const was = trigger?.config;
  const wasChat = was?.kind === "manual" && was.placement === "chat";
  // As the server saves it (`privateUseAfter`): private once its owner has it start using one, unless they pick the workspace.
  const startsUsing = used.length > 0 && isYours(trigger) && (!was || wasChat || polled(polls) !== polled(was.kind === "poll" ? was.toolId : undefined));
  const { used: usedBefore } = usePrivateTools(agentId, was?.kind === "poll" ? was.toolId : undefined, wasChat);
  // A Custom one's list is its dialog's: the form, shown only as it starts using an account, offers Private or Workspace.
  const access = ownOnStem ? "private" : (picksAccess ?? (!startsUsing && trigger && openToAll({ access: trigger.access ?? "" }) ? "workspace" : "private"));
  // What the form shows: sent when picked, or when the save would choose it.
  // Chosen in the form as it is made, or as its owner has it start using one; else in its dialog (`TriggerItemAccess`).
  // A chat's stays in the form: its dialog has no setting to offer it (`access.get`).
  const inForm = !trigger || startsUsing || wasChat || starts === "chat";
  // On Stem, without the permission, nothing to pick: it is theirs alone.
  const picks = inForm && !ownOnStem;
  const savesAccess = (asksAccess && inForm && (picksAccess !== null || startsUsing)) || (ownOnStem && !trigger);
  const [problem, setProblem] = useState<string | null>(null);
  const busy = create.isPending || update.isPending;
  const error = problem ?? create.error?.message ?? update.error?.message;
  const overriddenLabels = {
    name: t("sheet.overridden.name"),
    instructions: t("sheet.overridden.instructions"),
    config: t("sheet.overridden.config"),
    concurrency: t("sheet.overridden.concurrency"),
    rateCap: t("sheet.overridden.rateCap"),
    doneWhen: t("sheet.overridden.doneWhen"),
  };
  const held = !!trigger?.heldAt && trigger.enabled;
  const choices = STARTS.filter((s) => !trigger || KINDS[trigger.kind]!.includes(s));

  function save(form: HTMLFormElement, off = false) {
    if (!name.trim()) return setProblem(t("sheet.problem.name"));
    for (const list of starts === "webhook" ? [events, filterFields] : starts === "poll" ? [filterFields] : []) {
      const bad = list.check();
      if (bad) return (list.focus(), setProblem(bad));
    }
    // The schedule panel keeps what is typed while it can't be saved: never save another schedule than the one shown.
    if (form.querySelector('[aria-invalid="true"]')) return setProblem(t("sheet.problem.schedule"));
    // A signing secret or a spending limit typed in the sheet saves with its own button: never close on it unsaved.
    const unsaved = form.querySelector<HTMLElement>("[data-unsaved]")?.dataset.unsaved;
    if (unsaved === "signature" || unsaved === "budget" || unsaved === "passes") return setProblem(t(`sheet.problem.unsaved.${unsaved}`));
    if (starts === "webhook" && (!Number.isInteger(rateCap) || rateCap < 1 || rateCap > 1000)) return setProblem(t("sheet.problem.cap"));
    if (starts === "change") {
      if (!change.tableId) return setProblem(t("sheet.problem.table"));
      if (change.operations.length === 0) return setProblem(t("sheet.problem.operations"));
      if (change.fields?.length === 0) return setProblem(t("sheet.problem.fields"));
      if (!Number.isInteger(rateCap) || rateCap < 1 || rateCap > 1000) return setProblem(t("sheet.problem.cap"));
    }
    let pollArguments: Record<string, unknown> = {};
    if (starts === "poll") {
      if (!poll.toolId || !poll.action) return setProblem(t("sheet.problem.tool"));
      try {
        pollArguments = JSON.parse(poll.arguments || "{}") as Record<string, unknown>;
      } catch {
        return setProblem(t("sheet.problem.json"));
      }
      if (typeof pollArguments !== "object" || pollArguments === null || Array.isArray(pollArguments)) return setProblem(t("sheet.problem.jsonObject"));
      if (!poll.idPath.trim()) return setProblem(t("sheet.problem.idPath"));
      if (!Number.isInteger(poll.interval) || poll.interval < 60 || poll.interval > 86_400) return setProblem(t("sheet.problem.interval"));
      if (!Number.isInteger(rateCap) || rateCap < 1 || rateCap > 1000) return setProblem(t("sheet.problem.cap"));
    }
    setProblem(null);
    const fields = {
      name: name.trim(),
      instructions,
      concurrency: oneAtATime ? ("one-at-a-time" as const) : ("parallel" as const),
      ...(starts === "change" || starts === "poll" || starts === "webhook" ? { rateCap } : {}),
      config:
        starts === "schedule"
          ? { kind: "schedule" as const, ...schedule }
          : starts === "change"
            ? { kind: "primitive" as const, ...change }
            : starts === "poll"
              ? { kind: "poll" as const, ...poll, arguments: pollArguments, ...filterFields.config() }
              : starts === "webhook"
                ? { ...events.config(), ...filterFields.config() }
                : { kind: "manual" as const, placement: starts },
    };
    const ask = followsOwner ? ownershipAsk(current, runsOn, takeOver, enrolled) : takeOver ? { takeOver: true as const } : {};
    const check = starts === "chat" ? null : doneWhenOf(doneWhen, rowTableId);
    // Sent only when changed: a check a deletion broke since is kept as it is (and skipped) until it is changed.
    const changed = JSON.stringify(check) !== JSON.stringify(trigger?.doneWhen ?? null);
    // With the accounts it names: the trigger is opened for no other.
    const asked = savesAccess ? { access, accounts: accountsShown(used) } : {};
    if (trigger) update.save({ id: trigger.id, ...fields, enabled, ...ask, ...asked, ...(changed ? { doneWhen: check } : {}) });
    else
      create.mutate({
        agentId,
        ...fields,
        ...("workspaceKey" in ask ? { workspaceKey: ask.workspaceKey } : {}),
        ...asked,
        ...(off ? { enabled: false } : {}),
        ...(check ? { doneWhen: check } : {}),
      });
  }

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-md">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">{trigger ? t("sheet.edit") : t("sheet.create")}</SheetTitle>
          <SheetDescription>{t("sheet.description")}</SheetDescription>
        </SheetHeader>
        {trigger?.plugin && <PluginPart trigger={trigger} plugin={trigger.plugin.name} labels={overriddenLabels} onTaken={takePlugins} />}
        <form
          className="px-6 pb-6"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            // "Create, off": the trigger is made off, to try it before it starts by itself.
            save(e.currentTarget, e.nativeEvent.submitter?.dataset.off === "true");
          }}
        >
          {/* View alone: it is read and pressed, never changed (`edits`, the server's check). */}
          <ViewOnly locked={trigger?.edits === false} why={t(ownOnStem ? "sheet.viewOnlyStem" : "sheet.viewOnly")} className="grid gap-5">
            <FormField label={t("sheet.name")} htmlFor="trigger-name">
              <Input id="trigger-name" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
            </FormField>
            <div>
              <p className="mb-1.5 text-[13px] font-medium text-muted">{t("sheet.starts")}</p>
              <RadioGroup.Root
                value={starts}
                onValueChange={(s) => pickStart(s as Starts)}
                aria-label={t("sheet.starts")}
                className={cn("grid gap-1 rounded-xl bg-active p-1", choices.length > 1 && "grid-cols-2", choices.length > 2 && "sm:grid-cols-3")}
              >
                {choices.map((s) => (
                  <RadioGroup.Item key={s} value={s} disabled={s === "schedule" && !zone} className={segment}>
                    {t(`sheet.start.${s}.label`)}
                  </RadioGroup.Item>
                ))}
              </RadioGroup.Root>
              <p className="mt-1.5 text-[12px] text-faint">{t(`sheet.start.${starts}.hint`)}</p>
            </div>
            <FormField label={t("sheet.instructions")} htmlFor="trigger-instructions" hint={t("sheet.instructionsHint")}>
              <Textarea id="trigger-instructions" rows={5} value={instructions} maxLength={100_000} onChange={(e) => setInstructions(e.target.value)} />
            </FormField>
            {trigger && (
              <SpendingLimits subject={{ scope: "trigger", triggerId: trigger.id, schedule: trigger.config.kind === "schedule" }} name={trigger.name} />
            )}
            {starts === "webhook" ? (
              <>
                <WebhookTriggerPanel trigger={trigger} rateCap={rateCap} onRateCap={setRateCap} makeNow={!!created} events={events} />
                <DropsWaiting trigger={trigger} config={events.config()} />
                <FilterFields fields={filterFields} />
                <OneAtATime checked={oneAtATime} onChange={setOneAtATime} hint="oneAtATimeWebhook" />
                <RunsOn id="trigger-runs-on" current={current} choice={runsOn} onChoice={pick} />
                {trigger && <Enabled enabled={enabled} waitsFor={takingOver ? undefined : trigger.waitsFor} onChange={setEnabled} />}
              </>
            ) : starts === "poll" ? (
              <>
                <PollTriggerPanel agentId={agentId} trigger={trigger} config={poll} rateCap={rateCap} onChange={setPoll} onRateCap={setRateCap} />
                <DropsWaiting trigger={trigger} config={{ kind: "poll", ...poll }} />
                <FilterFields fields={filterFields} />
                <OneAtATime checked={oneAtATime} onChange={setOneAtATime} hint="oneAtATimePoll" />
                <RunsOn id="trigger-runs-on" current={current} choice={runsOn} onChoice={pick} />
                {trigger && <Enabled enabled={enabled} waitsFor={takingOver ? undefined : trigger.waitsFor} onChange={setEnabled} />}
              </>
            ) : starts === "change" ? (
              <>
                <PrimitiveTriggerPanel
                  config={change}
                  rateCap={rateCap}
                  events={trigger?.lastEvents ?? []}
                  conditionProblem={trigger && "conditionProblem" in trigger ? trigger.conditionProblem : null}
                  held={held}
                  onChange={setChange}
                  onRateCap={setRateCap}
                />
                <DropsWaiting trigger={trigger} config={{ kind: "primitive", ...change }} />
                {trigger?.config.kind === "primitive" && trigger.config.tableId !== "job" && <TryChange trigger={trigger} />}
                <OneAtATime checked={oneAtATime} onChange={setOneAtATime} hint="oneAtATimeChange" />
                <RunsOn id="trigger-runs-on" current={current} choice={runsOn} onChoice={pick} />
                {trigger && <Enabled enabled={enabled} waitsFor={takingOver ? undefined : trigger.waitsFor} onChange={setEnabled} />}
              </>
            ) : starts === "schedule" ? (
              <>
                <ScheduleTriggerPanel
                  key={configsTaken}
                  field={{ id: "trigger", key: "trigger", type: "schedule", label: name, ...schedule }}
                  schedule={trigger ? { enabled, waitsFor: takingOver ? undefined : trigger.waitsFor } : null}
                  fires={(trigger?.lastFires ?? []).map((f) => ({
                    scheduledFor: f.scheduledFor,
                    status: f.status,
                    runId: f.runId ?? null,
                    message: f.message ?? null,
                  }))}
                  onChange={({ cron, timezone }) => setSchedule({ cron, timezone })}
                  onPause={setEnabled}
                />
                <DropsWaiting trigger={trigger} config={{ kind: "schedule", ...schedule }} />
                {trigger && <TryTrigger trigger={trigger} label={t("try.now")} />}
                <OneAtATime checked={oneAtATime} onChange={setOneAtATime} hint="oneAtATimeSchedule" />
                <RunsOn id="trigger-runs-on" current={current} choice={runsOn} onChoice={pick} />
              </>
            ) : (
              trigger && <Enabled enabled={enabled} onChange={setEnabled} />
            )}
            {starts !== "chat" && <DoneWhenPanel {...{ agentId, rowTableId }} value={doneWhen} problem={trigger?.doneWhenProblem} onChange={setDoneWhen} />}
            {error && (
              // A refusal takes the focus; a problem of the form leaves it on its field.
              <p ref={problem ? undefined : focusOnMount} tabIndex={-1} role="alert" className="text-[13px] text-danger">
                {error}
              </p>
            )}
            {trigger && !inForm && <TriggerItemAccess trigger={trigger} used={used} />}
            {asksAccess && (inForm || used.length > 0) && (
              <TriggerAccess used={used} usedBefore={usedBefore} saves={savesAccess} choose={picks} trigger={trigger} value={access} onChange={setAccess} />
            )}
            {ownOnStem && (!trigger || ownersAlone({ access: trigger.access ?? "" })) && <p className="text-[13px] text-muted">{t("sheet.stemOwn")}</p>}
            {starts !== "chat" && starts !== "button" && <Recipient trigger={trigger} takeOver={takingOver} onTakeOver={takeItOver} />}
            <Drops trigger={trigger} opening={inForm && asksAccess && openToAll({ access })} takeOver={takingOver} />
            {!trigger && starts !== "chat" && starts !== "button" && (
              <p id="trigger-create-off-hint" className="text-[13px] text-muted">
                {t("sheet.createOffHint")}
              </p>
            )}
            <SheetButtons
              trigger={trigger}
              busy={busy}
              offOffered={!trigger && starts !== "chat" && starts !== "button"}
              deleteButton={deleteButton}
              onDelete={() => setDeleting(true)}
            />
          </ViewOnly>
        </form>
        {update.dialog}
        {deleting && trigger && <DeleteTrigger trigger={trigger} opener={deleteButton} onCancel={() => setDeleting(false)} onDone={done} />}
      </SheetContent>
    </Sheet>
  );
}

/**
 * Who an automatic trigger's Jobs are, so who receives their approval requests first: saving leaves them theirs. "Make it mine" by
 * someone else's name takes it over on save, as picking your subscription in "Runs on" does.
 */
function Recipient({ trigger, takeOver, onTakeOver }: { trigger?: Trigger; takeOver: boolean; onTakeOver: (takeOver: boolean) => void }) {
  const { t } = useTranslation("agents");
  const owner = trigger && "owner" in trigger ? trigger.owner : null;
  if (trigger && takeOver) {
    return (
      <p className="-mt-2 text-[13px] text-muted">
        {t("recipient.takingOver")}{" "}
        <Button type="button" variant="link" className="h-auto p-0 text-[13px]" onClick={() => onTakeOver(false)}>
          {t("recipient.keep")}
        </Button>
      </p>
    );
  }
  const key = !trigger ? "new" : owner?.you ? "yours" : owner ? "theirs" : "nobody";
  return (
    <p className="-mt-2 text-[13px] text-muted">
      {t(`recipient.${key}`, { name: owner?.name })}
      {key === "theirs" && (
        <>
          {" "}
          <Button type="button" variant="link" className="h-auto p-0 text-[13px]" onClick={() => onTakeOver(true)}>
            {t("recipient.makeMine")}
          </Button>
        </>
      )}
    </p>
  );
}

/** Whether the trigger is on: off, it starts no Job. `waitsFor`: whom it stays off for, until they accept their invitation. */
function Enabled({ enabled, waitsFor, onChange }: { enabled: boolean; waitsFor?: string | undefined; onChange: (enabled: boolean) => void }) {
  const { t } = useTranslation("agents");
  const why = useId();
  return (
    <div className="text-[14px]">
      <label className="flex items-center justify-between gap-3">
        {t("sheet.enabled")}
        <Switch
          aria-label={t("sheet.enabled")}
          aria-describedby={waitsFor ? why : undefined}
          disabled={!!waitsFor}
          checked={enabled && !waitsFor}
          onChange={(e) => onChange(e.target.checked)}
          className="size-4 accent-[var(--color-accent)]"
        />
      </label>
      {waitsFor && (
        <p id={why} className="text-[13px] text-muted">
          {t("triggers.waitsFor", { person: waitsFor })}
        </p>
      )}
    </div>
  );
}

/** Whether a Job of the trigger waits for the one going: `hint` says what happens to a fire meanwhile, by kind. */
function OneAtATime({ checked, onChange, hint }: { checked: boolean; onChange: (checked: boolean) => void; hint: string }) {
  const { t } = useTranslation("agents");
  return (
    <label className="flex items-start gap-3 text-[14px]">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-1 size-4 accent-[var(--color-accent)]" />
      <span>
        {t("sheet.oneAtATime")}
        <span className="block text-[12px] text-faint">{t(`sheet.${hint}` as never)}</span>
      </span>
    </label>
  );
}

/** Save, or Create and Create off for one that starts by itself, and Delete for one that isn't a plugin's. */
function SheetButtons({
  trigger,
  busy,
  offOffered,
  deleteButton,
  onDelete,
}: {
  trigger: Trigger | undefined;
  busy: boolean;
  offOffered: boolean;
  deleteButton: Ref<HTMLButtonElement>;
  onDelete: () => void;
}) {
  const { t } = useTranslation("agents");
  return (
    <div className="flex flex-wrap items-center gap-3">
      <SaveButton pending={busy} disabled={busy}>
        {trigger ? t("sheet.save") : t("sheet.createButton")}
      </SaveButton>
      {offOffered && (
        <SaveButton variant="outline" data-off="true" disabled={busy} aria-describedby="trigger-create-off-hint">
          {t("sheet.createOff")}
        </SaveButton>
      )}
      {trigger && !trigger.plugin && (
        <Button ref={deleteButton} type="button" variant="ghost" className="ml-auto text-danger" disabled={busy} onClick={onDelete}>
          {t("sheet.delete")}
        </Button>
      )}
    </div>
  );
}
