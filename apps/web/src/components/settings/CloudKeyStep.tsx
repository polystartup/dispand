import { ORPCError } from "@orpc/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, KeyRound, Loader2 } from "lucide-react";
import { type AriaAttributes, type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { api } from "../../lib/api.ts";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { presetName } from "./cloud-harness-input.ts";
import type { Harness } from "./HarnessSheet.tsx";
import { FormField } from "./parts.tsx";
import { useCan } from "../../lib/can.ts";

type Kind = Extract<Harness, { type: "cloud" }>["kind"];
type Detected = Awaited<ReturnType<typeof api.harnesses.detect>>;

/** The providers, each named by `harnesses:provider.<kind>`. */
export const CLOUD_PROVIDERS: Kind[] = ["anthropic", "openai", "openai-compatible"];

/** The providers the person may pick: an OpenAI-compatible server's address takes Manage harnesses (the server refuses it otherwise). */
export const useCloudProviders = (): Kind[] => (useCan("harnesses") ? CLOUD_PROVIDERS : CLOUD_PROVIDERS.filter((k) => k !== "openai-compatible"));

/**
 * What the key step found, for the rest of the form: where the key goes, the name to start from,
 * and the provider's models with the one to start from (`failure` says why there are none).
 */
export type CloudKey = {
  kind: Kind;
  baseUrl: string;
  apiKey: string;
  name: string;
  models: Detected["models"] | null;
  model: string | null;
  failure: string | null;
  /** The server's message key for `failure` (`harness.models.keyRefused`…), so a page can say it in its own words. */
  failureKey: string | null;
};

type Props = {
  /** Given what the key step found; the step stays read-only until it settles. */
  onNext: (key: CloudKey) => void | Promise<void>;
  onProviderPick?: (kind: Kind) => void;
  /** Absent where the step is the page's own card, not a sheet: no Cancel, and focus stays where the page puts it. */
  onCancel?: () => void;
  /** The primary action's words, "Next" by default. */
  submitLabel?: string;
  /** Why the last try failed, under the key. */
  error?: string | null;
  /** Keep the action on the key's line unless there are more fields to complete. */
  inline?: boolean;
  /** Fields the page adds after the provider's, such as a model when none was found. */
  children?: ReactNode;
};

/**
 * The first step of a new cloud harness: the API key and its provider (a key starting `sk-ant` picks
 * Anthropic), and the base URL of an OpenAI-compatible server. Next asks the provider for its models
 * through the server; the key is saved only with the harness.
 */
export function CloudKeyStep({ onNext, onProviderPick, onCancel, submitLabel, error, inline, children }: Props) {
  const { t } = useTranslation(["harnesses", "assistant"]);
  const queryClient = useQueryClient();
  const [apiKey, setApiKey] = useState("");
  const [kind, setKind] = useState<Kind | "">("");
  const [fromKey, setFromKey] = useState(false);
  // Picked by the person: a key never changes it again, so it can't go to another provider unseen.
  const [picked, setPicked] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  // From Next until the form opens: what is checked is what the form gets, so nothing is edited meanwhile.
  const [checking, setChecking] = useState(false);
  const detect = useMutation(orpc.harnesses.detect.mutationOptions());
  const compatible = kind === "openai-compatible";
  const moreFields = compatible || !!children;
  const ready = kind !== "" && (compatible ? baseUrl.trim() !== "" : apiKey.trim() !== "");

  function changeKey(value: string) {
    setApiKey(value);
    if (picked) return;
    // Inferred only while the key says so: another key is the person's to place.
    const anthropic = value.trim().startsWith("sk-ant");
    if (anthropic || fromKey) setKind(anthropic ? "anthropic" : "");
    setFromKey(anthropic);
  }

  async function next() {
    if (kind === "" || !ready || checking) return;
    setChecking(true);
    const target = { kind, baseUrl: compatible ? baseUrl.trim() : "", apiKey: apiKey.trim() };
    const [found, harnesses] = await Promise.allSettled([
      detect.mutateAsync({ kind, ...(target.baseUrl ? { baseUrl: target.baseUrl } : {}), ...(target.apiKey ? { apiKey: target.apiKey } : {}) }),
      queryClient.query(orpc.harnesses.list.queryOptions()),
    ]);
    const name = presetName(kind, harnesses.status === "fulfilled" ? harnesses.value.map((h) => h.name) : []);
    try {
      await onNext(
        found.status === "fulfilled"
          ? { ...target, name, models: found.value.models, model: found.value.model, failure: null, failureKey: null }
          : {
              ...target,
              name,
              models: null,
              model: null,
              failure: refusal(found.reason, t("cloud.detectUnknown"), ["BAD_REQUEST"]),
              failureKey: messageKey(found.reason),
            },
      );
    } finally {
      setChecking(false);
    }
  }

  const errorId = useId();
  const keyLabel = compatible ? t("cloud.apiKeyOptional") : t("cloud.apiKey");
  const keyInput = (
    <Input
      id="harness-api-key"
      type="password"
      autoComplete="off"
      value={apiKey}
      onChange={(e) => changeKey(e.target.value)}
      // eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the sheet just opened
      autoFocus={!!onCancel}
      placeholder={inline ? (compatible ? keyLabel : t("assistant:pasteKey")) : undefined}
      className={inline ? "flex-1 border-0 px-2 focus-visible:outline-hidden! md:text-[15px]" : undefined}
      aria-invalid={(inline && !!error) || undefined}
      aria-describedby={inline && error ? errorId : undefined}
    />
  );
  const providerSelect = (
    <ProviderSelect
      id="harness-provider"
      kind={kind}
      inline={inline}
      onPick={(picked) => {
        setKind(picked);
        setFromKey(false);
        setPicked(true);
        onProviderPick?.(picked);
      }}
    />
  );
  const submit = (
    <Button type="submit" disabled={!ready || checking} className={inline ? "ml-auto rounded-full px-5" : undefined}>
      {checking && <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden />}
      {checking ? t(compatible ? "sheet.checkingServer" : "sheet.checking") : (submitLabel ?? t("sheet.next"))}
      {inline && !checking && <ArrowRight aria-hidden />}
    </Button>
  );
  const baseUrlField = compatible && (
    <FormField label={t("cloud.baseUrl")} htmlFor="harness-base-url" hint={t("cloud.baseUrlHint")}>
      <Input id="harness-base-url" type="url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} aria-required />
    </FormField>
  );

  return (
    <form
      className={inline ? "w-full text-left" : "space-y-5"}
      onSubmit={(e) => {
        e.preventDefault();
        void next();
      }}
    >
      {inline ? (
        <fieldset disabled={checking} className="space-y-4">
          <div className="flex flex-wrap items-center gap-1 rounded-[1.75rem] border border-input bg-surface p-1.5 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-3 has-[input:focus-visible]:outline-accent has-[input[aria-invalid]]:border-danger">
            <div className="flex min-w-0 basis-full items-center pl-3 sm:flex-1 sm:basis-0">
              <KeyRound size={17} className="shrink-0 text-muted" aria-hidden />
              <label htmlFor="harness-api-key" className="sr-only">
                {keyLabel}
              </label>
              {keyInput}
            </div>
            <label htmlFor="harness-provider" className="sr-only">
              {t("cloud.provider")}
            </label>
            {providerSelect}
            {!moreFields && submit}
          </div>
          {error && (
            <p id={errorId} role="alert" className="px-4 text-[13px] text-danger">
              {error}
            </p>
          )}
          {baseUrlField}
          {children}
          {moreFields && <div className="flex">{submit}</div>}
        </fieldset>
      ) : (
        <>
          <fieldset disabled={checking} className="space-y-5">
            <FormField label={keyLabel} htmlFor="harness-api-key" hint={t("cloud.apiKeyHint")} error={error ?? undefined}>
              {keyInput}
            </FormField>
            <FormField label={t("cloud.provider")} htmlFor="harness-provider" hint={fromKey && kind === "anthropic" ? t("cloud.providerFromKey") : undefined}>
              {providerSelect}
            </FormField>
            {baseUrlField}
            {children}
          </fieldset>
          <div className="flex items-center gap-2 pt-1">
            {submit}
            {onCancel && (
              <Button type="button" variant="ghost" onClick={onCancel}>
                {t("sheet.cancel")}
              </Button>
            )}
          </div>
        </>
      )}
    </form>
  );
}

/** Passes its id and what FormField gives it (the hint) on to the trigger. */
function ProviderSelect({
  kind,
  inline,
  onPick,
  ...trigger
}: { id: string; kind: Kind | ""; inline?: boolean; onPick: (kind: Kind) => void } & AriaAttributes) {
  const { t } = useTranslation("harnesses");
  const providers = useCloudProviders();
  return (
    <Select value={kind} onValueChange={(v) => onPick(v as Kind)}>
      <SelectTrigger {...trigger} className={inline ? "border-0 font-medium hover:bg-hover" : "w-full"}>
        <SelectValue placeholder={t("cloud.pickProvider")} />
      </SelectTrigger>
      <SelectContent>
        {providers.map((value) => (
          <SelectItem key={value} value={value}>
            {t(`provider.${value}`)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** The message key of a server refusal (`message()` in the domain), or null for any other failure. */
function messageKey(e: unknown): string | null {
  const key = e instanceof ORPCError ? (e.data as { key?: unknown } | undefined)?.key : undefined;
  return typeof key === "string" ? key : null;
}
