import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";

/**
 * Confirming who one is, for what a session alone isn't enough for: a password, unless it was given in the last five
 * minutes. Someone who signs in without one is told to sign in again: `ready` is then false. The server checks it all again.
 */
export function useConfirmation() {
  const state = useQuery(orpc.organization.confirmation.queryOptions({ gcTime: 0, staleTime: 0 }));
  const check = useMutation(orpc.organization.confirm.mutationOptions());
  const [password, setPassword] = useState("");
  const needed = state.data && !state.data.confirmed ? state.data.by : null;
  return {
    needed,
    password,
    setPassword,
    ready: !!state.data && (needed === null || (needed === "password" && password !== "")),
    failed: state.isError,
    /** Checks the password where one is needed: throws the refusal. */
    confirm: async () => {
      if (needed !== "password") return;
      await check.mutateAsync({ password });
      setPassword("");
      await state.refetch();
    },
    /** Asked again: five minutes may be over since. */
    refresh: () => state.refetch(),
  };
}

export function ConfirmationField({
  confirmation: { needed, password, setPassword, failed },
  disabled,
}: {
  confirmation: ReturnType<typeof useConfirmation>;
  disabled: boolean;
}) {
  const { t } = useTranslation(["settings", "messages"]);
  const id = useId();
  if (failed)
    return (
      <p role="alert" className="text-[13px] text-danger">
        {t("confirmation.failed")}
      </p>
    );
  if (needed === "signIn") return <p className="text-[14px]">{t("messages:export.signInAgain")}</p>;
  if (needed !== "password") return null;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-[13px] font-medium text-muted">
        {t("confirmation.password")}
      </label>
      <Input id={id} type="password" autoComplete="current-password" value={password} disabled={disabled} onChange={(e) => setPassword(e.target.value)} />
    </div>
  );
}
