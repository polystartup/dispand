import { revalidateLogic, useForm, useSelector } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { cloudErrors, cloudInput, NO_EFFORT } from "./cloud-harness-input.ts";
import { BudgetAsk, HarnessPrice, useSpendingAsks } from "./HarnessPrice.tsx";
import { CLOUD_PROVIDERS, type CloudKey, useCloudProviders } from "./CloudKeyStep.tsx";
import { useHeldChoice } from "./HeldAccess.tsx";
import type { Harness } from "./HarnessSheet.tsx";
import { HarnessIcon, ModelEffortPicker } from "./HarnessModelPicker.tsx";
import { PickerField } from "./PickerPopup.tsx";
import { FormField } from "./parts.tsx";

type CloudHarness = Extract<Harness, { type: "cloud" }>;
type Kind = CloudHarness["kind"];
type Effort = NonNullable<CloudHarness["effort"]>;
type Values = Parameters<typeof cloudInput>[0];
/** What the model list was last asked for. */
type Probe = { kind: Kind; baseUrl: string; apiKey: string };

const defaultModels: Record<Kind, string> = { anthropic: "claude-opus-5-5", openai: "", "openai-compatible": "" };

type Props = {
  harness?: CloudHarness;
  /** A new harness's key step: what the form starts from. */
  preset?: CloudKey;
  onClose: () => void;
  onSaved: (harness: Harness, created: boolean) => void;
  /** False when the person may only read it: no field changes, and no Save. */
  changes?: boolean;
  /** Whether they may delete it, which its owner may even where they can't save it. */
  deletes?: boolean;
};

/** The form's values: the harness's (its key never comes back), a key step's, or a new harness's on Anthropic. */
function initialValues(harness: CloudHarness | undefined, preset: CloudKey | undefined): Values {
  const kind = harness?.kind ?? preset?.kind ?? "anthropic";
  return {
    name: harness?.name ?? preset?.name ?? "",
    kind,
    baseUrl: harness?.baseUrl ?? preset?.baseUrl ?? "",
    apiKey: preset?.apiKey ?? "",
    clearKey: false,
    // Found by the key step; typed when it found none, from the provider's usual one when it couldn't ask.
    model: harness?.model ?? (preset?.models ? (preset.model ?? "") : defaultModels[kind]),
    systemPrompt: harness?.systemPrompt ?? "",
    maxTokens: harness?.maxTokens?.toString() ?? "",
    effort: harness?.effort ?? NO_EFFORT,
    temperature: harness?.temperature?.toString() ?? "",
  };
}

/** The form of a cloud harness: a provider's API with a key, sealed on the server. */
export function CloudHarnessForm({ harness, preset, onClose, onSaved, changes = true, deletes = changes }: Props) {
  const { t, i18n } = useTranslation("harnesses");
  const providers = useCloudProviders();
  const queryClient = useQueryClient();
  // Read once, as the form opens: a read of the harness again doesn't change what is being edited.
  const [defaultValues] = useState(() => initialValues(harness, preset));
  const [error, setError] = useState<string | null>(null);
  // Set when the key or the base URL field is left, or the provider changes; the key step's, listed already.
  const [probe, setProbe] = useState<Probe | null>(() => {
    if (!preset) return null;
    const probe = { kind: preset.kind, baseUrl: preset.baseUrl, apiKey: preset.apiKey };
    const input = modelsInput(undefined, probe);
    if (preset.models && input) queryClient.setQueryData(orpc.harnesses.models.queryKey({ input }), preset.models);
    return probe;
  });
  const form = useForm({
    defaultValues,
    // Checked on the first submit, then as the fields change, so an error goes as its field is put right.
    validationLogic: revalidateLogic(),
    validators: { onDynamic: ({ value }) => ({ fields: cloudErrors(cloudInput(value), harness, t, i18n) }) },
    onSubmit: ({ value }) => save(cloudInput(value)),
  });
  const { kind, baseUrl, apiKey, clearKey, model, effort } = useSelector(form.store, (s) => s.values);
  const attempted = useSelector(form.store, (s) => s.submissionAttempts > 0);

  const create = useMutation(orpc.harnesses.create.mutationOptions());
  const update = useMutation(orpc.harnesses.update.mutationOptions());
  const del = useMutation(orpc.harnesses.delete.mutationOptions());
  const asks = useSpendingAsks(harness, kind, baseUrl, model.trim());
  const busy = create.isPending || update.isPending || del.isPending || asks.busy;
  // Fixed while a save is on its way, and once one made it (a later step failed): `update` never changes its access.
  const held = useHeldChoice("harness", true, busy || asks.made);

  const keySet = harness?.apiKeySet === true && !clearKey;
  // Only where it is needed: an OpenAI-compatible server, or a harness saved with one.
  const showsBaseUrl = (next: Kind) => next === "openai-compatible" || !!harness?.baseUrl;

  function changeKind(next: Kind) {
    form.setFieldValue("kind", next);
    // A new harness's model was found for, or typed for, the provider it leaves; back on the key step's, its model again.
    if (!harness) form.setFieldValue("model", next === preset?.kind ? defaultValues.model : defaultModels[next]);
    // A hidden address is never sent: the key would go there.
    const nextBaseUrl = showsBaseUrl(next) ? baseUrl.trim() : "";
    if (!showsBaseUrl(next)) form.setFieldValue("baseUrl", "");
    setProbe({ kind: next, baseUrl: nextBaseUrl, apiKey: apiKey.trim() });
  }

  // Once its fields pass: the harness, its budget and its model's price, as `useSpendingAsks` writes them.
  async function save(input: ReturnType<typeof cloudInput>) {
    if (!asks.valid) return;
    try {
      onSaved(
        await asks.save(
          { create: () => create.mutateAsync({ ...input, access: held.access }), update: (id) => update.mutateAsync({ ...input, id }) },
          input.model,
        ),
        !harness,
      );
    } catch (e) {
      setError(refusal(e, t("sheet.saveFailed"), ["BAD_REQUEST"]));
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

  const leave = () => setProbe({ kind, baseUrl: baseUrl.trim(), apiKey: apiKey.trim() });

  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        // One save at a time: a second before the first has written would make the harness twice.
        if (form.state.isSubmitting) return;
        // Every attempt clears the last one's error, a save the checks stop too.
        setError(null);
        void form.handleSubmit();
      }}
    >
      <fieldset disabled={!changes} className="min-w-0 space-y-5">
        {preset?.failure && (
          <p role="status" className="rounded-xl bg-soft px-4 py-3 text-[13px]">
            {t("cloud.detectFailed", { reason: preset.failure })}
          </p>
        )}

        <form.Field name="name">
          {(field) => (
            <FormField label={t("sheet.name")} htmlFor="harness-name" error={field.state.meta.errors[0]}>
              {/* eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the sheet just opened */}
              <Input id="harness-name" value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} aria-required autoFocus />
            </FormField>
          )}
        </form.Field>

        <ProviderIcon kind={kind} />

        <FormField label={t("cloud.provider")} htmlFor="harness-provider">
          <Select value={kind} onValueChange={(v) => changeKind(v as Kind)} disabled={!!harness}>
            <SelectTrigger id="harness-provider" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(harness ? CLOUD_PROVIDERS : providers).map((value) => (
                <SelectItem key={value} value={value}>
                  {t(`provider.${value}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormField>

        {showsBaseUrl(kind) && (
          <form.Field name="baseUrl">
            {(field) => (
              <FormField
                label={kind === "openai-compatible" ? t("cloud.baseUrl") : t("cloud.baseUrlOptional")}
                htmlFor="harness-base-url"
                hint={kind === "openai-compatible" ? t("cloud.baseUrlHint") : t("cloud.baseUrlDefault")}
                error={field.state.meta.errors[0]}
              >
                <Input
                  id="harness-base-url"
                  type="url"
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                  onBlur={leave}
                  aria-required={kind === "openai-compatible"}
                />
              </FormField>
            )}
          </form.Field>
        )}

        <form.Field name="apiKey">
          {(field) => (
            <FormField
              label={kind === "openai-compatible" ? t("cloud.apiKeyOptional") : t("cloud.apiKey")}
              htmlFor="harness-api-key"
              // A saved harness with no key (one removed) can't run: said where its owner types one.
              hint={harness && !harness.apiKeySet && kind !== "openai-compatible" ? t("cloud.keyNeeded") : t("cloud.apiKeyHint")}
              error={field.state.meta.errors[0]}
            >
              <Input
                id="harness-api-key"
                type="password"
                autoComplete="off"
                value={field.state.value}
                onChange={(e) => field.handleChange(e.target.value)}
                onBlur={leave}
                placeholder={keySet ? t("cloud.keySet") : ""}
                aria-required={kind !== "openai-compatible" && !keySet}
              />
            </FormField>
          )}
        </form.Field>
        {harness?.apiKeySet && kind === "openai-compatible" && !apiKey && (
          <label className="flex items-center gap-2 text-[13px] text-muted">
            <input type="checkbox" checked={clearKey} onChange={(e) => form.setFieldValue("clearKey", e.target.checked)} />
            {t("cloud.removeKey")}
          </label>
        )}

        <form.Field name="model">
          {(field) => (
            <ModelField
              harness={harness}
              probe={probe}
              showEffort={kind !== "openai-compatible"}
              effort={effort === NO_EFFORT ? null : effort}
              onEffortChange={(next) => form.setFieldValue("effort", next ?? NO_EFFORT)}
              disabled={busy}
              value={field.state.value}
              onChange={field.handleChange}
              error={field.state.meta.errors[0]}
            />
          )}
        </form.Field>

        <form.Field name="systemPrompt">
          {(field) => (
            <FormField label={t("cloud.systemPrompt")} htmlFor="harness-system-prompt" hint={t("cloud.systemPromptHint")} error={field.state.meta.errors[0]}>
              <Textarea id="harness-system-prompt" value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} rows={3} />
            </FormField>
          )}
        </form.Field>

        <form.Field name="maxTokens">
          {(field) => (
            <FormField label={t("cloud.maxTokens")} htmlFor="harness-max-tokens" hint={t("cloud.maxTokensHint")} error={field.state.meta.errors[0]}>
              <Input id="harness-max-tokens" type="number" step={1} value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} />
            </FormField>
          )}
        </form.Field>

        {kind === "openai-compatible" && (
          <form.Field name="temperature">
            {(field) => (
              <FormField label={t("cloud.temperature")} htmlFor="harness-temperature" error={field.state.meta.errors[0]}>
                <Input id="harness-temperature" type="number" step={0.1} value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} />
              </FormField>
            )}
          </form.Field>
        )}

        {kind === "openai-compatible" && model.trim() && <HarnessPrice model={model.trim()} asks={asks} attempted={attempted} />}

        <BudgetAsk asks={asks} attempted={attempted} />
        {!harness && held.choice}
      </fieldset>

      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      <HarnessActions editing={!!harness} changes={changes} deletes={deletes} pending={busy} disabled={busy} onClose={onClose} onDelete={() => void remove()} />
    </form>
  );
}

/** The harness's icon, its provider's mark: shown, not chosen. */
/** A harness form's Save (or Create), Cancel and Delete: Save and Delete only for who may change it. */
export function HarnessActions({
  editing,
  changes,
  deletes,
  pending,
  disabled,
  onClose,
  onDelete,
}: {
  editing: boolean;
  changes: boolean;
  deletes: boolean;
  pending: boolean;
  disabled: boolean;
  onClose: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation("harnesses");
  return (
    <div className="flex items-center gap-2 pt-1">
      {changes && (
        <SaveButton pending={pending} disabled={disabled}>
          {editing ? t("sheet.save") : t("sheet.create")}
        </SaveButton>
      )}
      <Button type="button" variant="ghost" onClick={onClose}>
        {t("sheet.cancel")}
      </Button>
      {editing && deletes && (
        <Button type="button" variant="ghost" className="ml-auto text-danger" disabled={pending} onClick={onDelete}>
          {t("sheet.delete")}
        </Button>
      )}
    </div>
  );
}

function ProviderIcon({ kind }: { kind: Kind }) {
  const { t } = useTranslation("harnesses");
  return (
    <div>
      <p className="mb-1.5 text-[13px] font-medium text-muted">{t("cloud.icon")}</p>
      <div className="flex items-center gap-2">
        <HarnessIcon harness={{ type: "cloud", kind }} />
        <span className="text-[12px] text-faint">{t("cloud.iconHint")}</span>
      </div>
    </div>
  );
}

/** What the model list is asked for: a saved harness by its id while the form still points where it was saved, else what the form holds once it can be listed. */
function modelsInput(harness: CloudHarness | undefined, probe: Probe | null) {
  const savedTarget = harness && !probe?.apiKey && (probe ? probe.kind === harness.kind && probe.baseUrl === (harness.baseUrl ?? "") : true);
  if (savedTarget && harness.apiKeySet) return { harnessId: harness.id };
  if (probe && (probe.apiKey || probe.kind === "openai-compatible") && (probe.kind !== "openai-compatible" || probe.baseUrl))
    return { kind: probe.kind, ...(probe.baseUrl ? { baseUrl: probe.baseUrl } : {}), ...(probe.apiKey ? { apiKey: probe.apiKey } : {}) };
  return null;
}

/**
 * The model: picked from the provider's list once it lists its models (or typed, for one it
 * doesn't list), else typed. A saved harness lists with its stored key until the form changes
 * where it points or the key.
 */
function ModelField({
  harness,
  probe,
  showEffort,
  effort,
  onEffortChange,
  disabled,
  value,
  onChange,
  error,
}: {
  harness: CloudHarness | undefined;
  probe: Probe | null;
  showEffort: boolean;
  effort: Effort | null;
  onEffortChange: (value: Effort | null) => void;
  disabled: boolean;
  value: string;
  onChange: (model: string) => void;
  error?: string;
}) {
  const { t } = useTranslation("harnesses");
  const id = useId();
  const input = modelsInput(harness, probe);
  const models = useQuery({
    ...orpc.harnesses.models.queryOptions({ input: input ?? { harnessId: "" } }),
    enabled: input !== null,
    retry: false,
    staleTime: 60_000,
  });
  const hint = models.isError ? t("cloud.modelsFailed") : input ? undefined : t("cloud.enterKey");
  const chosen = models.data?.find((m) => m.id === value)?.label ?? (value || t("cloud.chooseModel"));
  return (
    <div className="space-y-1">
      {/* A button can't say aria-required: its description does. */}
      <span id={id + "-required"} className="sr-only">
        {t("cloud.modelRequired")}
      </span>
      <PickerField
        label={t("cloud.defaultModel")}
        value={showEffort && effort ? `${chosen} · ${t(`cloud.${effort}`)}` : chosen}
        className="w-[32rem]"
        buttonProps={{
          disabled,
          "aria-invalid": !!error,
          "aria-describedby": [id + "-required", error && id + "-error", hint && id + "-hint"].filter(Boolean).join(" "),
        }}
      >
        {(oneColumn) => (
          <ModelEffortPicker
            oneColumn={oneColumn}
            models={models.data ?? []}
            model={value}
            effort={effort}
            showEffort={showEffort}
            modelInputLabel={t("cloud.model")}
            modelMaxLength={200}
            columnTitles={{ models: t("cloud.defaultModel"), reasoning: t("cloud.defaultEffort") }}
            disabled={disabled}
            onModelChange={(model, nextEffort) => {
              onChange(model);
              onEffortChange(nextEffort);
            }}
            onEffortChange={onEffortChange}
          />
        )}
      </PickerField>
      {error && (
        <p id={id + "-error"} role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      {hint && (
        <p id={id + "-hint"} className="text-xs text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}
