import { ORPCError } from "@orpc/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { type ReactNode, useState } from "react";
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

type Kind = Extract<Harness, { type: "cloud" }>["kind"];
type Detected = Awaited<ReturnType<typeof api.harnesses.detect>>;

/** The providers, each named by `harnesses:provider.<kind>`. */
export const CLOUD_PROVIDERS: Kind[] = ["anthropic", "openai", "openai-compatible"];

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
  /** Given what the key step found; the step stays read-only, reading "Checking the key…", until it settles. */
  onNext: (key: CloudKey) => void | Promise<void>;
  /** Absent where the step is the page's own card, not a sheet: no Cancel, and focus stays where the page puts it. */
  onCancel?: () => void;
  /** The primary action's words, "Next" by default. */
  submitLabel?: string;
  /** Why the last try failed, under the key. */
  error?: string | null;
  /** Fields the page adds after the provider's, such as a model when none was found. */
  children?: ReactNode;
};

/**
 * The first step of a new cloud harness: the API key and its provider (a key starting `sk-ant` picks
 * Anthropic), and the base URL of an OpenAI-compatible server. Next asks the provider for its models
 * through the server; the key is saved only with the harness.
 */
export function CloudKeyStep({ onNext, onCancel, submitLabel, error, children }: Props) {
  const { t } = useTranslation("harnesses");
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

  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        void next();
      }}
    >
      <fieldset disabled={checking} className="space-y-5">
        <FormField
          label={compatible ? t("cloud.apiKeyOptional") : t("cloud.apiKey")}
          htmlFor="harness-api-key"
          hint={t("cloud.apiKeyHint")}
          error={error ?? undefined}
        >
          <Input
            id="harness-api-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => changeKey(e.target.value)}
            // eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the sheet just opened
            autoFocus={!!onCancel}
          />
        </FormField>

        <FormField label={t("cloud.provider")} htmlFor="harness-provider" hint={fromKey && kind === "anthropic" ? t("cloud.providerFromKey") : undefined}>
          <Select
            value={kind}
            onValueChange={(v) => {
              setKind(v as Kind);
              setFromKey(false);
              setPicked(true);
            }}
          >
            <SelectTrigger id="harness-provider" className="w-full">
              <SelectValue placeholder={t("cloud.pickProvider")} />
            </SelectTrigger>
            <SelectContent>
              {CLOUD_PROVIDERS.map((value) => (
                <SelectItem key={value} value={value}>
                  {t(`provider.${value}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormField>

        {compatible && (
          <FormField label={t("cloud.baseUrl")} htmlFor="harness-base-url" hint={t("cloud.baseUrlHint")}>
            <Input id="harness-base-url" type="url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} aria-required />
          </FormField>
        )}
        {children}
      </fieldset>

      <div className="flex items-center gap-2 pt-1">
        <Button type="submit" disabled={!ready || checking}>
          {checking && <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden />}
          {checking ? t("sheet.checking") : (submitLabel ?? t("sheet.next"))}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel}>
            {t("sheet.cancel")}
          </Button>
        )}
      </div>
    </form>
  );
}

/** The message key of a server refusal (`message()` in the domain), or null for any other failure. */
function messageKey(e: unknown): string | null {
  const key = e instanceof ORPCError ? (e.data as { key?: unknown } | undefined)?.key : undefined;
  return typeof key === "string" ? key : null;
}
