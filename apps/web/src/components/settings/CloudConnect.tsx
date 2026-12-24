import { useMutation } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { orpc, workspaceHeaders } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { cloudInput, NO_EFFORT } from "./cloud-harness-input.ts";
import { type CloudKey, CloudKeyStep } from "./CloudKeyStep.tsx";
import { ModelEffortPicker } from "./HarnessModelPicker.tsx";
import { PickerField } from "./PickerPopup.tsx";

/** What a refused key step says, in the page's words: the provider's refusal, or a key that looks like another provider's. */
function keyError(t: TFunction<["assistant", "harnesses"]>, key: CloudKey): string {
  const provider = t(`harnesses:provider.${key.kind}`);
  const anthropicKey = key.apiKey.startsWith("sk-ant");
  const elsewhere = key.kind !== "openai-compatible" && anthropicKey !== (key.kind === "anthropic");
  switch (key.failureKey) {
    case "harness.models.keyRefused":
      return elsewhere ? t("otherProvider", { provider }) : t("keyRefused", { provider });
    case "harness.models.keyNoAccess":
      return t("keyNoAccess", { provider });
    // Only a server of the person's own has an address to check: on Anthropic or OpenAI, an error is theirs, and passes.
    case "harness.models.unreachable":
    case "harness.models.answered":
    case "harness.models.notFound":
    case "harness.models.notList":
      return key.kind === "openai-compatible" && key.failure ? key.failure : t("unreachable", { provider });
    default:
      return key.failure ?? t("connectFailed");
  }
}

/**
 * Connects a model in place, as a card of the page (the first-run page, a setup card): the harness
 * form's key step, then Connect saves the harness with the values the form's next step would start
 * from, without showing it (the model too, unless none was found for the key). The key goes from
 * here to `harnesses.create` only. From a setup card, `runId` names its conversation, which wakes.
 */
export function CloudConnect({
  runId,
  inline,
  onProviderPick,
  onConnected,
}: {
  runId?: string;
  inline?: boolean;
  onProviderPick?: (kind: CloudKey["kind"]) => void;
  onConnected: (harnessId: string) => Promise<unknown>;
}) {
  const { t } = useTranslation(["assistant", "harnesses"]);
  const { current } = useWorkspaces();
  const create = useMutation(orpc.harnesses.create.mutationOptions());
  const [error, setError] = useState<string | null>(null);
  // The models of a key no default model was found for, and where it goes: the Model field shows until one is picked.
  const [listed, setListed] = useState<{ target: string; models: NonNullable<CloudKey["models"]> } | null>(null);
  const [model, setModel] = useState("");

  async function connect(key: CloudKey) {
    setError(null);
    if (key.failure !== null) return setError(keyError(t, key));
    // A model picked for another key or provider isn't this one's.
    const target = [key.kind, key.baseUrl, key.apiKey].join("\n");
    const chosen = key.model ?? (listed?.target === target ? model.trim() : "");
    if (!chosen) {
      setModel("");
      return setListed({ target, models: key.models ?? [] });
    }
    // The tab moved to another workspace while the key was checked: the key isn't saved there.
    if (workspaceHeaders()["dispand-workspace"] !== current?.workspaceId) return;
    let harnessId: string;
    try {
      const { kind, baseUrl, apiKey } = key;
      // An OpenAI-compatible server has no provider's name: its address names it.
      const name = key.name || new URL(baseUrl).host;
      const input = cloudInput({
        name,
        kind,
        baseUrl,
        apiKey,
        clearKey: false,
        model: chosen,
        systemPrompt: "",
        maxTokens: "",
        effort: NO_EFFORT,
        temperature: "",
      });
      harnessId = (await create.mutateAsync({ ...input, ...(runId ? { runId } : {}) })).id;
    } catch (e) {
      return setError(refusal(e, t("connectFailed"), ["BAD_REQUEST"]));
    }
    await onConnected(harnessId);
  }

  return (
    <CloudKeyStep inline={inline} onProviderPick={onProviderPick} onNext={connect} submitLabel={t("connect")} error={error}>
      {listed && (
        <PickerField
          label={t("harnesses:cloud.defaultModel")}
          value={listed.models.find((m) => m.id === model)?.label ?? (model || t("harnesses:cloud.chooseModel"))}
          className="w-80"
        >
          {(oneColumn) => (
            <ModelEffortPicker
              oneColumn={oneColumn}
              models={listed.models}
              model={model}
              effort={null}
              showEffort={false}
              modelInputLabel={t("harnesses:cloud.model")}
              modelMaxLength={200}
              columnTitles={{ models: t("harnesses:cloud.defaultModel") }}
              onModelChange={setModel}
              onEffortChange={() => undefined}
            />
          )}
        </PickerField>
      )}
    </CloudKeyStep>
  );
}
