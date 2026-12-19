import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Input } from "@/components/ui/input";
import { AuthCallError, authErrorMessage, changePassword } from "../../lib/auth-call.ts";

/** Better Auth's default bounds for a password. */
const MIN = 8;
const MAX = 128;

/** Change password, in Your profile: one button until opened, then the current and the new password. Saving it ends the person's other sessions. */
export function PasswordForm() {
  const { t } = useTranslation("shell");
  const { t: authText } = useTranslation("auth");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const hintId = useId();
  if (!open) {
    return (
      <div className="space-y-2 border-t border-line pt-4">
        {done && (
          <p role="status" className="text-[13px] text-muted">
            {t("password.done")}
          </p>
        )}
        <Button
          variant="outline"
          onClick={() => {
            setOpen(true);
            setDone(false);
          }}
        >
          {t("password.change")}
        </Button>
      </div>
    );
  }
  return (
    <form
      className="space-y-3 border-t border-line pt-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        const next = form.get("newPassword") as string;
        setError(null);
        // Checked here so that a 400 from the server means the current password was wrong. No maxLength: a longer pasted password would be cut, not refused.
        if (next.length < MIN || next.length > MAX) {
          setError(t("password.length"));
          return;
        }
        setBusy(true);
        try {
          await changePassword(form.get("currentPassword") as string, next);
          setOpen(false);
          setDone(true);
        } catch (err) {
          setError(err instanceof AuthCallError && err.status === 400 ? t("password.wrong") : authErrorMessage(authText, err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="block text-[13px] font-medium text-muted">
        {t("password.current")}
        {/* eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the fields just opened */}
        <Input name="currentPassword" type="password" autoComplete="current-password" required autoFocus className="mt-1.5" />
      </label>
      <label className="block text-[13px] font-medium text-muted">
        {t("password.new")}
        <Input name="newPassword" type="password" autoComplete="new-password" required aria-describedby={hintId} className="mt-1.5" />
      </label>
      <p id={hintId} className="text-[13px] text-muted">
        {t("password.hint")}
      </p>
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <SaveButton pending={busy} disabled={busy}>
          {t("password.save")}
        </SaveButton>
      </div>
    </form>
  );
}
