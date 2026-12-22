import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";
import { Choice } from "../spending/Choice.tsx";

export type SignaturePreset = "github" | "stripe" | "hmac";

/**
 * A webhook trigger's signature check: none, or a preset with the signing secret the person types. Once saved, the
 * secret is never shown again: the section says it is set, with Replace and Remove.
 */
export function WebhookSignature({ triggerId, preset }: { triggerId: string; preset: SignaturePreset | null }) {
  const { t } = useTranslation("agents");
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [choice, setChoice] = useState<SignaturePreset | "none">(preset ?? "none");
  const [secret, setSecret] = useState("");
  const save = useMutation(
    orpc.triggers.setSignature.mutationOptions({
      onSuccess: () => {
        setEditing(false);
        setSecret("");
        void queryClient.invalidateQueries({ queryKey: orpc.triggers.key() });
      },
    }),
  );
  const submit = () => {
    if (choice !== "none" && secret.trim() && !save.isPending) save.mutate({ id: triggerId, preset: choice, secret });
  };
  const options = [
    { value: "none" as const, label: t("webhook.signature.none") },
    { value: "github" as const, label: t("webhook.signature.github") },
    { value: "stripe" as const, label: t("webhook.signature.stripe") },
    { value: "hmac" as const, label: t("webhook.signature.hmac") },
  ];

  return (
    <div className="mt-2 grid gap-2">
      <p className="text-[13px] font-medium text-muted">{t("webhook.signature.label")}</p>
      {preset && !editing ? (
        <>
          <p className="text-[14px]">{t("webhook.signature.set", { preset: t(`webhook.signature.${preset}`) })}</p>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setChoice(preset);
                setEditing(true);
              }}
            >
              {t("webhook.signature.replace")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-danger"
              disabled={save.isPending}
              onClick={() => save.mutate({ id: triggerId, preset: null })}
            >
              {t("webhook.signature.remove")}
            </Button>
          </div>
        </>
      ) : (
        <>
          <Choice label={t("webhook.signature.label")} value={choice} options={options} onChange={setChoice} />
          {/* Inside the trigger sheet's form: no form of its own, so Enter and Save never submit the sheet. */}
          {choice !== "none" && (
            <div className="grid gap-2">
              <label htmlFor="webhook-signing-secret" className="text-[13px] font-medium">
                {t("webhook.signature.secret")}
              </label>
              <Input
                id="webhook-signing-secret"
                type="password"
                autoComplete="off"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  submit();
                }}
              />
              <p className="text-[13px] text-muted">{t(`webhook.signature.hint.${choice}`)}</p>
            </div>
          )}
          <div className="flex gap-2">
            {choice !== "none" && (
              <Button type="button" size="sm" disabled={!secret.trim() || save.isPending} onClick={submit}>
                {t("webhook.signature.save")}
              </Button>
            )}
            {preset && (
              <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
                {t("webhook.signature.cancel")}
              </Button>
            )}
          </div>
        </>
      )}
      {save.error && (
        <p role="alert" className="text-[13px] text-danger">
          {save.error.message}
        </p>
      )}
    </div>
  );
}
