import { revalidateLogic, useForm, useSelector } from "@tanstack/react-form";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { cloudErrors, cloudInput, NO_EFFORT } from "./cloud-harness-input.ts";
import { BudgetAsk, HarnessPrice, useSpendingAsks } from "./HarnessPrice.tsx";
import type { Harness } from "./HarnessSheet.tsx";
import { FormField } from "./parts.tsx";

type CloudHarness = Extract<Harness, { type: "cloud" }>;
type Kind = CloudHarness["kind"];
type Effort = NonNullable<CloudHarness["effort"]>;
type Values = Parameters<typeof cloudInput>[0];
/** What the model list was last asked for. */
type Probe = { kind: Kind; baseUrl: string; apiKey: string };

/** The providers, each named by `harnesses:provider.<kind>`. */
const KINDS: Kind[] = ["anthropic", "openai", "openai-compatible"];

const defaultModels: Record<Kind, string> = { anthropic: "claude-opus-5-5", openai: "", "openai-compatible": "" };
const OTHER = "__other";

type Props = {
  harness?: CloudHarness;
  onClose: () => void;
  onSaved: (harness: Harness, created: boolean) => void;
};

/** The form's values: the harness's (its key never comes back), or a new harness's on Anthropic. */
function initialValues(harness: CloudHarness | undefined): Values {
  return {
    name: harness?.name ?? "",
    kind: harness?.kind ?? "anthropic",
    baseUrl: harness?.baseUrl ?? "",
    apiKey: "",
    clearKey: false,
    model: harness?.model ?? defaultModels.anthropic,
    systemPrompt: harness?.systemPrompt ?? "",
    maxTokens: harness?.maxTokens?.toString() ?? "",
    effort: harness?.effort ?? NO_EFFORT,
    temperature: harness?.temperature?.toString() ?? "",
  };
}

/** The form of a cloud harness: a provider's API with a key, sealed on the server. */
export function CloudHarnessForm({ harness, onClose, onSaved }: Props) {
  const { t, i18n } = useTranslation("harnesses");
  // Read once, as the form opens: a read of the harness again doesn't change what is being edited.
  const [defaultValues] = useState(() => initialValues(harness));
  const [error, setError] = useState<string | null>(null);
  // Set when the key or the base URL field is left, or the provider changes.
  const [probe, setProbe] = useState<Probe | null>(null);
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

  const keySet = harness?.apiKeySet === true && !clearKey;

  function changeKind(next: Kind) {
    form.setFieldValue("kind", next);
    if (!harness && (!model || model === defaultModels[kind])) form.setFieldValue("model", defaultModels[next]);
    setProbe({ kind: next, baseUrl: baseUrl.trim(), apiKey: apiKey.trim() });
  }

  // Once its fields pass: the harness, its budget and its model's price, as `useSpendingAsks` writes them.
  async function save(input: ReturnType<typeof cloudInput>) {
    if (!asks.valid) return;
    try {
      onSaved(await asks.save({ create: () => create.mutateAsync(input), update: (id) => update.mutateAsync({ ...input, id }) }, input.model), !harness);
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
      <form.Field name="name">
        {(field) => (
          <FormField label={t("sheet.name")} htmlFor="harness-name" error={field.state.meta.errors[0]}>
            {/* eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the sheet just opened */}
            <Input id="harness-name" value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} aria-required autoFocus />
          </FormField>
        )}
      </form.Field>

      <FormField label={t("cloud.provider")} htmlFor="harness-provider">
        <Select value={kind} onValueChange={(v) => changeKind(v as Kind)} disabled={!!harness}>
          <SelectTrigger id="harness-provider" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {KINDS.map((value) => (
              <SelectItem key={value} value={value}>
                {t(`provider.${value}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FormField>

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

      <form.Field name="apiKey">
        {(field) => (
          <FormField
            label={kind === "openai-compatible" ? t("cloud.apiKeyOptional") : t("cloud.apiKey")}
            htmlFor="harness-api-key"
            hint={t("cloud.apiKeyHint")}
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
        {(field) => <ModelField harness={harness} probe={probe} value={field.state.value} onChange={field.handleChange} error={field.state.meta.errors[0]} />}
      </form.Field>

      {kind === "openai-compatible" && model.trim() && <HarnessPrice model={model.trim()} asks={asks} attempted={attempted} />}

      <form.Field name="systemPrompt">
        {(field) => (
          <FormField label={t("cloud.systemPrompt")} htmlFor="harness-system-prompt" hint={t("cloud.systemPromptHint")} error={field.state.meta.errors[0]}>
            <Textarea id="harness-system-prompt" value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} rows={3} />
          </FormField>
        )}
      </form.Field>

      <form.Field name="maxTokens">
        {(field) => (
          <FormField label={t("cloud.maxTokens")} htmlFor="harness-max-tokens" error={field.state.meta.errors[0]}>
            <Input id="harness-max-tokens" type="number" step={1} value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} />
          </FormField>
        )}
      </form.Field>

      {kind === "openai-compatible" ? (
        <form.Field name="temperature">
          {(field) => (
            <FormField label={t("cloud.temperature")} htmlFor="harness-temperature" error={field.state.meta.errors[0]}>
              <Input id="harness-temperature" type="number" step={0.1} value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} />
            </FormField>
          )}
        </form.Field>
      ) : (
        <FormField label={t("cloud.effort")} htmlFor="harness-effort">
          <Select value={effort} onValueChange={(v) => form.setFieldValue("effort", v as Effort | typeof NO_EFFORT)}>
            <SelectTrigger id="harness-effort" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_EFFORT}>{t("cloud.effortDefault")}</SelectItem>
              <SelectItem value="low">{t("cloud.low")}</SelectItem>
              <SelectItem value="medium">{t("cloud.medium")}</SelectItem>
              <SelectItem value="high">{t("cloud.high")}</SelectItem>
            </SelectContent>
          </Select>
        </FormField>
      )}

      <BudgetAsk asks={asks} attempted={attempted} />

      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2 pt-1">
        <Button type="submit" disabled={busy}>
          {harness ? t("sheet.save") : t("sheet.create")}
        </Button>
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
  );
}

/**
 * The model: picked from the provider's list once it lists its models (or typed, for one it
 * doesn't list), else typed. A saved harness lists with its stored key until the form changes
 * where it points or the key.
 */
function ModelField({
  harness,
  probe,
  value,
  onChange,
  error,
}: {
  harness: CloudHarness | undefined;
  probe: Probe | null;
  value: string;
  onChange: (model: string) => void;
  error?: string;
}) {
  const { t } = useTranslation("harnesses");
  const [otherModel, setOtherModel] = useState(false);
  const savedTarget = harness && !probe?.apiKey && (probe ? probe.kind === harness.kind && probe.baseUrl === (harness.baseUrl ?? "") : true);
  const modelsInput =
    savedTarget && harness.apiKeySet
      ? { harnessId: harness.id }
      : probe && (probe.apiKey || probe.kind === "openai-compatible") && (probe.kind !== "openai-compatible" || probe.baseUrl)
        ? { kind: probe.kind, ...(probe.baseUrl ? { baseUrl: probe.baseUrl } : {}), ...(probe.apiKey ? { apiKey: probe.apiKey } : {}) }
        : null;
  const models = useQuery({
    ...orpc.harnesses.models.queryOptions({ input: modelsInput ?? { harnessId: "" } }),
    enabled: modelsInput !== null,
    retry: false,
    staleTime: 60_000,
  });
  const listed = models.data ?? [];
  const picking = listed.length > 0 && !otherModel;
  return (
    <FormField
      label={t("cloud.model")}
      htmlFor="harness-model"
      hint={models.isError ? t("cloud.modelsFailed") : modelsInput ? undefined : t("cloud.enterKey")}
      error={error}
    >
      {picking ? (
        <Select value={listed.some((m) => m.id === value) ? value : ""} onValueChange={(v) => (v === OTHER ? setOtherModel(true) : onChange(v))}>
          <SelectTrigger id="harness-model" className="w-full">
            <SelectValue placeholder={t("sheet.pickModel")} />
          </SelectTrigger>
          <SelectContent>
            {listed.map((m) => (
              <SelectItem key={m.id} value={m.id}>
                {m.label}
              </SelectItem>
            ))}
            <SelectItem value={OTHER}>{t("cloud.other")}</SelectItem>
          </SelectContent>
        </Select>
      ) : (
        <Input id="harness-model" value={value} onChange={(e) => onChange(e.target.value)} aria-required />
      )}
    </FormField>
  );
}
