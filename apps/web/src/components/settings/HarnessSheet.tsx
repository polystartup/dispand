import { cliTooOld } from "@dispand/runner-protocol";
import { useForm, useSelector } from "@tanstack/react-form";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useId, useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { api } from "../../lib/api.ts";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { AddRunner } from "./AddRunner.tsx";
import { ModelEffortPicker } from "./HarnessModelPicker.tsx";
import { PickerField } from "./PickerPopup.tsx";
import { CloudHarnessForm } from "./CloudHarnessForm.tsx";
import { type CloudKey, CloudKeyStep } from "./CloudKeyStep.tsx";
import { cliLabels, FormField, missingKey } from "./parts.tsx";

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
  onClose: () => void;
  onSaved: (harness: Harness, created: boolean) => void;
};

const TYPES = ["cloud", "cli"] as const;

/** The "New harness" sheet (Cloud or CLI), or the editor of an existing harness. Mount it only while open. */
export function HarnessSheet({ harness, runners, type: chosen, runnerId, runId, onClose, onSaved }: Props) {
  const { t } = useTranslation("harnesses");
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
          ) : type === "cloud" ? (
            <CloudHarnessForm harness={harness?.type === "cloud" ? harness : undefined} preset={key ?? undefined} onClose={onClose} onSaved={onSaved} />
          ) : (
            <CliHarnessForm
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
        </div>
      </SheetContent>
    </Sheet>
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
  step: "form" | "runner";
  setStep: (step: "form" | "runner") => void;
};

function CliHarnessForm({ harness, runners, runnerId: connected, runId, step, setStep, onClose, onSaved }: CliProps) {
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
  const detected = !!reportedVersion(kind, runner);
  const existingRunnerId = harness?.kind === kind ? harness.runnerId : undefined;
  const canSave = detected || runnerId === existingRunnerId;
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
            // A Private runner serves only its owner's own work: a harness on it is Private too.
            ...(runner?.access === "private" ? { access: "private" as const } : {}),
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

          {error && (
            <p role="alert" className="text-[13px] text-danger">
              {error}
            </p>
          )}
          <div className="flex items-center gap-2 pt-1">
            <SaveButton pending={busy} disabled={busy || !name.trim() || !canSave}>
              {harness ? t("sheet.save") : t("sheet.create")}
            </SaveButton>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t("sheet.cancel")}
            </Button>
            {harness && (
              <Button type="button" variant="ghost" className="ml-auto text-danger" disabled={busy} onClick={() => void remove()}>
                {t("sheet.delete")}
              </Button>
            )}
          </div>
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
  return (
    <FormField label={t("sheet.permissions")} htmlFor="harness-permissions" hint={permissionMode === "bypassPermissions" ? bypassHint(t, runner) : undefined}>
      <Select value={permissionMode} onValueChange={(v) => onChange(v as PermissionMode)}>
        <SelectTrigger id="harness-permissions" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {cliPermissions[kind].map((value) => (
            <SelectItem key={value} value={value}>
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
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation("harnesses");
  const { runners, kind, runner, value, existingRunnerId, onChange } = props;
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
              <SelectItem key={r.id} value={r.id} disabled={!eligible}>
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
