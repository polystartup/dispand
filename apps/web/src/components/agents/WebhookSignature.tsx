import { standardKey } from "@dispand/domain/triggers/model";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";
import { FormField } from "../settings/parts.tsx";
import { Choice } from "../spending/Choice.tsx";

const SECRET_FIELD = "webhook-signing-secret";

export type SignaturePreset = "github" | "stripe" | "standard" | "hmac";

/**
 * A webhook trigger's signature check: none, or a preset with the signing secret the person types. Once saved, the
 * secret is never shown again: the section says it is set, with Replace and Remove.
 */
export function WebhookSignature({ triggerId, preset: given }: { triggerId: string; preset: SignaturePreset | null }) {
  const { t } = useTranslation("agents");
  const queryClient = useQueryClient();
  // What this section saved last, while the server's value is the one it saved over: a trigger just made isn't read
  // again by its sheet, and a later change from elsewhere wins.
  const [saved, setSaved] = useState<{ over: SignaturePreset | null; value: SignaturePreset | null }>();
  if (saved && saved.over !== given) setSaved(undefined); // the server's own value is read: it wins from now on
  const preset = saved && saved.over === given ? saved.value : given;
  const [editing, setEditing] = useState(false);
  const [choice, setChoice] = useState<SignaturePreset | "none">(preset ?? "none");
  const [secret, setSecret] = useState("");
  const [refused, setRefused] = useState(false);
  const save = useMutation(
    orpc.triggers.setSignature.mutationOptions({
      onSuccess: (_result, { preset: now }) => {
        setSaved({ over: given, value: now });
        setChoice(now ?? "none");
        setEditing(false);
        setSecret("");
        void queryClient.invalidateQueries({ queryKey: orpc.triggers.key() });
      },
    }),
  );
  const submit = () => {
    if (choice === "none" || !secret.trim() || save.isPending) return;
    if (choice === "standard" && !standardKey(secret.trim())) {
      setRefused(true);
      document.getElementById(SECRET_FIELD)?.focus();
      return;
    }
    save.mutate({ id: triggerId, preset: choice, secret });
  };
  const options = [
    { value: "none" as const, label: t("webhook.signature.none") },
    { value: "github" as const, label: t("webhook.signature.github") },
    { value: "stripe" as const, label: t("webhook.signature.stripe") },
    { value: "standard" as const, label: t("webhook.signature.standard") },
    { value: "hmac" as const, label: t("webhook.signature.hmac") },
  ];

  // Typed but not saved: the sheet's own Save refuses, and says so, rather than close on it.
  const unsaved = (!preset || editing) && choice !== "none" && secret.trim() !== "";
  return (
    <div className="mt-2 grid gap-2" data-unsaved={unsaved ? "signature" : undefined}>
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
          <Choice label={t("webhook.signature.label")} value={choice} options={options} onChange={setChoice} className="max-sm:w-full max-sm:grid-flow-row" />
          {/* Inside the trigger sheet's form: no form of its own, so Enter and Save never submit the sheet. */}
          {choice !== "none" && (
            <FormField
              label={t("webhook.signature.secret")}
              htmlFor={SECRET_FIELD}
              hint={t(`webhook.signature.hint.${choice}`)}
              error={refused && choice === "standard" ? t("webhook.signature.badStandard") : undefined}
            >
              <Input
                id={SECRET_FIELD}
                type="password"
                autoComplete="off"
                value={secret}
                onChange={(e) => {
                  setSecret(e.target.value);
                  setRefused(false);
                }}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  submit();
                }}
              />
            </FormField>
          )}
          <div className="flex gap-2">
            {choice !== "none" && (
              <Button type="button" size="sm" disabled={!secret.trim() || save.isPending} onClick={submit}>
                {t("webhook.signature.save")}
              </Button>
            )}
            {preset && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setEditing(false);
                  setSecret("");
                }}
              >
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
