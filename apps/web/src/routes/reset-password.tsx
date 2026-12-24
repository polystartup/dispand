import { ORPCError } from "@orpc/client";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AuthCard, Field, FormError, SubmitButton } from "../components/auth/AuthCard.tsx";
import { api } from "../lib/api.ts";
import { useHydratedMark } from "../lib/hydrated-mark.ts";

/** A new password for any account, set with the server's setup code: for whoever runs the server. Only where the server makes its own accounts. */
export const Route = createFileRoute("/reset-password")({
  beforeLoad: ({ context }) => {
    const { needsSetup, enrollsAccounts } = context.auth;
    if (needsSetup) throw redirect({ to: "/setup" });
    if (!enrollsAccounts) throw redirect({ to: "/login" });
  },
  component: ResetPassword,
});

const link = "min-h-11 inline-flex items-center text-sm font-medium text-accent hover:underline";

function ResetPassword() {
  useHydratedMark();
  const { t } = useTranslation("auth");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  return (
    <AuthCard title={t("reset.title")} subtitle={t("reset.subtitle")}>
      {done ? (
        <div className="space-y-3">
          <p role="status" className="text-[15px]">
            {t("reset.done")}
          </p>
          {/* A full load: sign-in reads the server's state afresh. */}
          <a href="/login" className={link}>
            {t("reset.signIn")}
          </a>
        </div>
      ) : (
        <form
          method="post"
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const data = new FormData(form);
            setBusy(true);
            setError(null);
            try {
              await api.auth.resetPassword({
                email: data.get("email") as string,
                password: data.get("password") as string,
                setupCode: data.get("setupCode") as string,
              });
              setDone(true);
            } catch (err) {
              const code = err instanceof ORPCError ? String(err.code) : null;
              setError(code === "TOO_MANY_REQUESTS" ? t("error.tooMany") : code === "FORBIDDEN" ? t("reset.wrongCode") : t("error.other"));
              if (code === "FORBIDDEN") (form.elements.namedItem("setupCode") as HTMLInputElement).value = "";
            } finally {
              setBusy(false);
            }
          }}
        >
          {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the page holds only this form, so focus starts in it */}
          <Field label={t("reset.email")} name="email" type="email" autoComplete="username" required autoFocus />
          <Field label={t("reset.password")} name="password" type="password" autoComplete="new-password" minLength={8} required />
          <Field label={t("setup.code")} name="setupCode" autoComplete="off" required />
          <p className="-mt-2 text-[13px] text-muted">{t("setup.codeHint")}</p>
          <FormError message={error} />
          <SubmitButton busy={busy}>{t("reset.submit")}</SubmitButton>
        </form>
      )}
    </AuthCard>
  );
}
