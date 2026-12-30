import { ownersAlone } from "@dispand/domain/access/settings";
import { cliTooOld } from "@dispand/runner-protocol";
import { useForm, useSelector } from "@tanstack/react-form";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useEffect, useId, useRef, useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { api } from "../../lib/api.ts";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { AddRunner } from "./AddRunner.tsx";
import { ModelEffortPicker } from "./HarnessModelPicker.tsx";
import { PickerField } from "./PickerPopup.tsx";
import { CloudHarnessForm, HarnessActions } from "./CloudHarnessForm.tsx";
import { type CloudKey, CloudKeyStep } from "./CloudKeyStep.tsx";
import { cliLabels, FormField, missingKey } from "./parts.tsx";
import { useHeldChoice } from "./HeldAccess.tsx";
import { ItemAccess } from "../access/ItemAccess.tsx";
import { useCan } from "../../lib/can.ts";

export type Runner = Awaited<ReturnType<typeof api.runners.list>>[number];

/** What a runner needs for bypass mode: the container runner allows it (its worker is the sandbox), the bare install needs its local opt-in. */
const BYPASS_HINT = { container: undefined, bare: "sheet.bypassHint", unknown: "sheet.bypassHintEither" } as const;
function bypassHint(t: TFunction<"harnesses">, runner?: Runner): string | undefined {
  const key = BYPASS_HINT[runner?.kind ?? "unknown"];
  return key && t(key);
}
export type Harness = Awaited<ReturnType<typeof api.harnesses.list>>[number];
type CliHarness = Extract<Harness, { type: "cli" }>;

const ADD_RUNNER = "__add-runner";

/** The tabs of the harness settings. */
/** The tabs of the harness settings; each label is a key of the `harnesses` namespace. */
export const harnessTabs = [
  { to: "/settings/harnesses", label: "tabs.harnesses" },
  { to: "/settings/harnesses/runners", label: "tabs.runners" },
] as const;

type PermissionMode = CliHarness["permissionMode"];

/** The modes that let a CLI run more without asking than its default: the server's `WIDENING`. */
const WIDER: readonly PermissionMode[] = ["acceptEdits", "bypassPermissions"];

/** The permission modes each CLI's sessions accept (the runner protocol's). */
const cliPermissions: Record<CliHarness["kind"], PermissionMode[]> = {
  "claude-code": ["default", "acceptEdits", "plan", "bypassPermissions"],
  codex: ["default", "bypassPermissions"],
};

function reportedVersion(kind: CliHarness["kind"], runner?: Runner) {
  return kind === "codex" ? runner?.clis.codex?.version : runner?.clis.claude;
}

/** A CLI and its version as the runner last reported it, e.g. "Claude Code 2.1.0". */
export function cliVersion(t: TFunction<"harnesses">, kind: CliHarness["kind"], runner: Runner | undefined): string {
  const version = reportedVersion(kind, runner);
  return version ? t("cliVersion", { cli: cliLabels[kind], version }) : cliLabels[kind];
}

type Props = {
  /** The harness being edited; absent when creating. */
  harness?: Harness;
  runners: Runner[];
  /** A new harness's kind, when the page chose it already. */
  type?: Harness["type"];
  /** A new CLI harness's runner, when the page connected one already. */
  runnerId?: string;
  /** The conversation whose setup card adds it: it wakes once the harness runs. */
  runId?: string;
  /** A new one for Stem: the workspace's, on a runner that serves the workspace (`agents.ensureAssistant`). */
  forStem?: boolean;
  onClose: () => void;
  onSaved: (harness: Harness, created: boolean) => void;
};

const TYPES = ["cloud", "cli"] as const;

/** The "New harness" sheet (Cloud or CLI), or the editor of an existing harness. Mount it only while open. */
export function HarnessSheet({ harness: opened, runners, type: chosen, runnerId, runId, forStem, onClose, onSaved }: Props) {
  const { t } = useTranslation("harnesses");
  // Its access as the list has it now: changed in its "Who has access" dialog while the sheet is open, it follows.
  const listed = useQuery({ ...orpc.harnesses.list.queryOptions(), enabled: !!opened, select: (list) => list.find((h) => h.id === opened?.id) });
  // Its key too: made Private, a model key loses it (`access.set`), and the form asks for another.
  const harness =
    opened && listed.data
      ? { ...opened, access: listed.data.access, mine: listed.data.mine, ...("apiKeySet" in listed.data ? { apiKeySet: listed.data.apiKeySet } : {}) }
      : opened;
  // Who manages harnesses deletes any and changes a Workspace one; someone else's Private one only its owner changes.
  const manages = useCan("harnesses");
  const deletes = !harness || manages || (harness.mine && ownersAlone(harness));
  const changes = deletes && !(harness && ownersAlone(harness) && !harness.mine);
  // A key at its own address takes Manage harnesses to save (`refuseWider`): its owner may still delete it.
  const edits = changes && (manages || harness?.type !== "cloud" || (harness.kind !== "openai-compatible" && !harness.baseUrl));
  const [type, setType] = useState<Harness["type"] | null>(harness?.type ?? chosen ?? null);
  const [step, setStep] = useState<"form" | "runner">("form");
  // A new cloud harness starts from its key; the form opens once the key step is done.
  const [key, setKey] = useState<CloudKey | null>(null);
  const keyStep = type === "cloud" && !harness && !key;
  const title =
    type === null
      ? t("sheet.new")
      : step === "runner"
        ? t("sheet.addRunner")
        : harness
          ? t("sheet.edit")
          : type === "cloud"
            ? t("sheet.newCloud")
            : t("sheet.newCli");
  const description =
    type === null
      ? t("sheet.where")
      : keyStep
        ? t("sheet.keyDescription")
        : type === "cloud"
          ? t("sheet.cloudDescription")
          : step === "runner"
            ? t("sheet.runnerDescription")
            : t("sheet.cliDescription");

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-md">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">{title}</SheetTitle>
          <SheetDescription>{description}</SheetDescription>
        </SheetHeader>
        <div className="px-6 pb-6">
          {type === null ? (
            <div className="grid gap-3">
              {TYPES.map((value) => (
                <button key={value} type="button" onClick={() => setType(value)} className="rounded-xl bg-stripe px-4 py-3 text-left transition hover:bg-soft">
                  <span className="block text-[15px] font-medium">{t(`sheet.type.${value}.label`)}</span>
                  <span className="block text-[13px] text-muted">{t(`sheet.type.${value}.text`)}</span>
                </button>
              ))}
            </div>
          ) : keyStep ? (
            <CloudKeyStep onNext={setKey} onCancel={onClose} />
          ) : (
            <>
              {harness && step === "form" && <HeldInfo harness={harness} changes={changes} edits={edits} />}
              {type === "cloud" ? (
                <CloudHarnessForm
                  harness={harness?.type === "cloud" ? harness : undefined}
                  preset={key ?? undefined}
                  onClose={onClose}
                  onSaved={onSaved}
                  changes={edits}
                  deletes={deletes}
                />
              ) : (
                <CliHarnessForm
                  changes={changes}
                  deletes={deletes}
                  forStem={forStem}
                  harness={harness?.type === "cli" ? harness : undefined}
                  runners={runners}
                  runnerId={runnerId}
                  runId={runId}
                  step={step}
                  setStep={setStep}
                  onClose={onClose}
                  onSaved={onSaved}
                />
              )}
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** A saved harness's access: who it serves, set in its "Who has access" dialog; who added it, to who oversees; and whether it is paused. */
function HeldInfo({ harness, changes, edits }: { harness: Harness; changes: boolean; edits: boolean }) {
  const { t } = useTranslation("harnesses");
  return (
    <div className="mb-5 space-y-2 text-[14px]">
      <ItemAccess
        item={{ kind: "harness", id: harness.id }}
        extraOf={() => ({ notes: (_access, _state, notes) => notes?.keyGoes && <p>{t("heldAccess.keyGoes")}</p> })}
      />
      {harness.owner && <p className="text-muted">{t("list.addedBy", { name: harness.owner.name })}</p>}
      {harness.paused && <p className="text-danger">{t("heldAccess.pausedDetail")}</p>}
      {!edits && (
        <p className="text-muted">{t(changes ? "sheet.addressManagers" : ownersAlone(harness) && !harness.mine ? "sheet.ownerChanges" : "sheet.cantChange")}</p>
      )}
    </div>
  );
}

/** What keeps this CLI from running on `runner` for the workspace, and what to do; undefined when nothing does. */
export function cliFault(t: TFunction<"harnesses">, kind: CliHarness["kind"], runner: Runner): string | undefined {
  if (!reportedVersion(kind, runner)) return t("sheet.cliNotReported", { cli: cliLabels[kind], runner: runner.name });
  const min = cliTooOld(kind, runner.clis);
  if (min) return t("sheet.cliTooOld", { cli: cliLabels[kind], version: reportedVersion(kind, runner), min, runner: runner.name });
  const provider = missingKey(kind, runner.clis);
  if (provider) return t("sheet.noKey", { cli: cliVersion(t, kind, runner), runner: runner.name, provider: t(`provider.${provider}`), key: provider });
  const codex = runner.clis.codex;
  if (kind === "codex" && codex && !codex.signedIn && !runner.clis.modelKeys?.includes("openai"))
    return t("sheet.codexSignedOut", { version: codex.version, runner: runner.name });
}

function cliStatus(t: TFunction<"harnesses">, kind: CliHarness["kind"], runner?: Runner): string | undefined {
  const fault = runner && cliFault(t, kind, runner);
  if (fault || kind !== "codex" || !runner?.clis.codex) return fault;
  const { version } = runner.clis.codex;
  // The runner's own key, not a login: never called signed in.
  return runner.clis.modelKeys?.includes("openai") ? t("sheet.codexKey", { version, runner: runner.name }) : t("sheet.codexSignedIn", { version });
}

type CliProps = Omit<Props, "harness"> & {
  harness?: CliHarness;
  /** False when the person may only read it: no field changes, and no Save. */
  changes: boolean;
  /** Whether they may delete it: who manages harnesses, someone else's Private one too. */
  deletes: boolean;
  step: "form" | "runner";
  setStep: (step: "form" | "runner") => void;
};

function CliHarnessForm({ harness, runners, runnerId: connected, runId, step, setStep, onClose, onSaved, changes, deletes, forStem }: CliProps) {
  const { t } = useTranslation("harnesses");
  // Read once, as the form mounts: a later read of the harness doesn't change what is being edited.
  const [defaultValues] = useState(() => ({
    name: harness?.name ?? "",
    runnerId: harness?.runnerId ?? connected ?? "",
    kind: harness?.kind ?? "claude-code",
    permissionMode: harness?.permissionMode ?? "default",
    model: harness?.model ?? "",
    effort: harness?.effort ?? null,
  }));
  const form = useForm({ defaultValues, onSubmit: ({ value }) => save(value) });
  const { name, runnerId, kind, permissionMode, model, effort } = useSelector(form.store, (s) => s.values);
  const runner = runners.find((r) => r.id === runnerId);
  // A Private runner serves only its owner's own work: a harness on it is Private too.
  const held = useHeldChoice("harness", !runner || !ownersAlone(runner));
  const detected = !!reportedVersion(kind, runner);
  const existingRunnerId = harness?.kind === kind ? harness.runnerId : undefined;
  const theirs = !forStem && (!harness || (ownersAlone(harness) && harness.mine));
  // A Private runner serves its owner alone (`requireRunner`): only their own Private harness goes there, however it was picked.
  const serves = (r?: Runner) => !r || !ownersAlone(r) || (r.mine && theirs) || r.id === existingRunnerId;
  const canSave = (detected || runnerId === existingRunnerId) && serves(runner);
  const models = useQuery({ ...orpc.harnesses.models.queryOptions({ input: { runnerId, kind } }), enabled: detected, retry: false, staleTime: 60_000 });
  const [error, setError] = useState<string | null>(null);
  const create = useMutation(orpc.harnesses.create.mutationOptions());
  const update = useMutation(orpc.harnesses.update.mutationOptions());
  const del = useMutation(orpc.harnesses.delete.mutationOptions());
  const busy = create.isPending || update.isPending || del.isPending;

  async function save(value: typeof defaultValues) {
    if (!canSave) return;
    const shared = {
      type: "cli" as const,
      name: value.name,
      runnerId: value.runnerId,
      ...(value.model.trim() ? { model: value.model.trim() } : {}),
      ...(value.effort !== (harness?.effort ?? null) ? { effort: value.effort } : {}),
    };
    const fields =
      value.kind === "codex"
        ? { ...shared, kind: value.kind, permissionMode: value.permissionMode as Extract<CliHarness, { kind: "codex" }>["permissionMode"] }
        : { ...shared, kind: value.kind, permissionMode: value.permissionMode };
    try {
      const saved = harness
        ? await update.mutateAsync({ ...fields, id: harness.id })
        : await create.mutateAsync({
            ...fields,
            access: forStem ? "workspace" : held.access,
            ...(runId ? { runId } : {}),
          });
      onSaved(saved, !harness);
    } catch (e) {
      setError(refusal(e, t("sheet.saveFailed")));
    }
  }

  async function remove() {
    if (!harness) return;
    setError(null);
    try {
      await del.mutateAsync({ id: harness.id });
      onSaved(harness, false);
    } catch (e) {
      const used = typeof e === "object" && e !== null && "code" in e && e.code === "CONFLICT";
      setError(used ? t("sheet.inUse") : t("sheet.deleteFailed"));
    }
  }

  return (
    <>
      {step === "runner" ? (
        <AddRunner
          onCancel={() => setStep("form")}
          onConnected={(id) => {
            form.setFieldValue("runnerId", id);
            // A wider mode may not hold on the runner just added: back to Default, chosen again if it does.
            if (WIDER.includes(permissionMode)) form.setFieldValue("permissionMode", "default");
            setStep("form");
          }}
        />
      ) : (
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            void form.handleSubmit();
          }}
        >
          <fieldset disabled={!changes} className="min-w-0 space-y-5">
            <form.Field name="name">
              {(field) => (
                <FormField label={t("sheet.name")} htmlFor="harness-name" error={field.state.meta.errors[0]}>
                  {/* eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the sheet just opened */}
                  <Input id="harness-name" value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} maxLength={100} required autoFocus />
                </FormField>
              )}
            </form.Field>

            <FormField label={t("sheet.cli")} htmlFor="harness-cli">
              <Select
                value={kind}
                onValueChange={(v) => {
                  const next = v as CliHarness["kind"];
                  form.setFieldValue("kind", next);
                  // Codex has no "Accept file edits" or "Plan only".
                  if (!cliPermissions[next].includes(permissionMode)) form.setFieldValue("permissionMode", "default");
                }}
              >
                <SelectTrigger id="harness-cli" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(cliLabels).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>

            <RunnerField
              runners={runners}
              kind={kind}
              runner={runner}
              value={runnerId}
              existingRunnerId={existingRunnerId}
              serves={serves}
              onChange={(v) => (v === ADD_RUNNER ? setStep("runner") : form.setFieldValue("runnerId", v))}
            />

            <PermissionField kind={kind} runner={runner} permissionMode={permissionMode} onChange={(v) => form.setFieldValue("permissionMode", v)} />

            <DefaultModel
              models={models.data}
              failed={models.isError}
              model={model}
              effort={effort}
              busy={busy}
              onChange={(next, nextEffort) => {
                form.setFieldValue("model", next);
                form.setFieldValue("effort", nextEffort);
              }}
              onEffortChange={(next) => form.setFieldValue("effort", next)}
            />
            {!harness && !forStem && held.choice}
          </fieldset>

          {error && (
            <p role="alert" className="text-[13px] text-danger">
              {error}
            </p>
          )}
          <HarnessActions
            editing={!!harness}
            changes={changes}
            deletes={deletes}
            pending={busy}
            disabled={busy || !name.trim() || !canSave}
            onClose={onClose}
            onDelete={() => void remove()}
          />
        </form>
      )}
    </>
  );
}

/** A CLI harness's default model and effort: a button saying them, which opens the chat's lists. */
function DefaultModel({
  models,
  failed,
  model,
  effort,
  busy,
  onChange,
  onEffortChange,
}: {
  models: ComponentProps<typeof ModelEffortPicker>["models"] | undefined;
  failed: boolean;
  model: string;
  effort: ComponentProps<typeof ModelEffortPicker>["effort"];
  busy: boolean;
  onChange: ComponentProps<typeof ModelEffortPicker>["onModelChange"];
  onEffortChange: ComponentProps<typeof ModelEffortPicker>["onEffortChange"];
}) {
  const { t } = useTranslation("harnesses");
  const hintId = useId();
  const chosen = models?.find((m) => m.id === model)?.label ?? (model || t("sheet.cliDefault"));
  return (
    <>
      <PickerField
        label={t("sheet.defaultModel")}
        value={[chosen, effort && t(`cloud.${effort}`)].filter(Boolean).join(" · ")}
        className="w-[32rem]"
        buttonProps={{ disabled: busy, "aria-describedby": hintId }}
      >
        {(oneColumn) => (
          <ModelEffortPicker
            oneColumn={oneColumn}
            models={models ?? []}
            model={model}
            effort={effort}
            showEffort
            defaultModelLabel={t("sheet.cliDefault")}
            modelInputLabel={t("cloud.model")}
            disabled={busy}
            onModelChange={onChange}
            onEffortChange={onEffortChange}
          />
        )}
      </PickerField>
      <p id={hintId} className="text-xs text-muted">
        {failed ? t("sheet.modelsFailed") : t("sheet.defaultModelHint")}
      </p>
    </>
  );
}

function PermissionField({
  kind,
  runner,
  permissionMode,
  onChange,
}: {
  kind: CliHarness["kind"];
  runner?: Runner;
  permissionMode: PermissionMode;
  onChange: (mode: PermissionMode) => void;
}) {
  const { t } = useTranslation("harnesses");
  // A wider mode takes Manage harnesses, except on the person's own Private runner (the server's `refuseWider`).
  const widens = useCan("harnesses") || (!!runner && ownersAlone(runner) && !!runner.mine);
  // Moved to a runner where it can't keep a wider mode: back to Default, as the server would refuse it.
  const shown = useRef(runner?.id);
  useEffect(() => {
    // Not a runner gone from the list (`runner` undefined): only another one picked.
    if (!runner || shown.current === runner.id) return;
    shown.current = runner.id;
    if (!widens && WIDER.includes(permissionMode)) onChange("default");
  }, [runner, widens, permissionMode, onChange]);
  const hint = permissionMode === "bypassPermissions" ? bypassHint(t, runner) : widens ? undefined : t("sheet.modeManagers");
  return (
    <FormField label={t("sheet.permissions")} htmlFor="harness-permissions" hint={hint}>
      <Select value={permissionMode} onValueChange={(v) => onChange(v as PermissionMode)}>
        <SelectTrigger id="harness-permissions" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {cliPermissions[kind].map((value) => (
            <SelectItem key={value} value={value} disabled={!widens && WIDER.includes(value)}>
              {t(`permission.${value}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </FormField>
  );
}

/** The runner a CLI harness runs on: those that report the CLI, a saved one's own, and the way to add one. */
function RunnerField(props: {
  runners: Runner[];
  kind: CliHarness["kind"];
  runner?: Runner;
  value: string;
  existingRunnerId?: string;
  /** Whether a runner may take this harness (`CliHarnessForm`). */
  serves: (runner: Runner) => boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation("harnesses");
  const { runners, kind, runner, value, existingRunnerId, serves, onChange } = props;
  return (
    <FormField label={t("sheet.runner")} htmlFor="harness-runner" hint={cliStatus(t, kind, runner)}>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id="harness-runner" className="w-full">
          <SelectValue placeholder={t("sheet.pickRunner")} />
        </SelectTrigger>
        <SelectContent>
          {runners.map((r) => {
            const eligible = !!reportedVersion(kind, r) || r.id === existingRunnerId;
            return (
              <SelectItem key={r.id} value={r.id} disabled={!eligible || !serves(r)}>
                {eligible
                  ? t(r.status === "online" ? "sheet.runnerOption" : r.status === "outdated" ? "sheet.runnerOutdated" : "sheet.runnerOffline", {
                      name: r.name,
                    })
                  : t("sheet.cliNotReported", { runner: r.name, cli: cliLabels[kind] })}
              </SelectItem>
            );
          })}
          <SelectItem value={ADD_RUNNER}>{t("sheet.addRunnerOption")}</SelectItem>
        </SelectContent>
      </Select>
    </FormField>
  );
}
