import shell from "#web-shell";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Field, FormError, SubmitButton } from "./AuthCard.tsx";
import { ShellPlace, useShellText } from "../shell/ShellPlace.tsx";
import { authErrorMessage, codeErrorMessage, signIn, signInIsOver, signInWithCode } from "../../lib/auth-call.ts";

type SignInFormProps = { email?: string; onSuccess: () => Promise<void> | void; invitation?: string; returnTo?: string };

/**
 * The sign-in form, or the build's shell's sign-in in its place (`signIn`), which gets the
 * invitation's token and the path to come back to, and finishes its own navigation. A shell's sign-in that fails shows a
 * retryable error, never the form it replaced.
 */
export function SignInForm(props: SignInFormProps) {
  const { signIn: Place } = shell;
  return Place ? <ShellSignIn Place={Place} invitation={props.invitation ?? null} returnTo={props.returnTo ?? null} /> : <PasswordSignIn {...props} />;
}

function ShellSignIn({ Place, invitation, returnTo }: { Place: NonNullable<typeof shell.signIn>; invitation: string | null; returnTo: string | null }) {
  const { t } = useTranslation("auth");
  const text = useShellText();
  return (
    <ShellPlace
      fallback={(retry) => (
        <div role="alert" className="space-y-3">
          <p className="text-sm text-danger">{t("signIn.shellFailed")}</p>
          <button type="button" className="min-h-11 text-sm font-medium text-accent hover:underline" onClick={retry}>
            {t("signIn.retry")}
          </button>
        </div>
      )}
    >
      <Place invitation={invitation} returnTo={returnTo} t={text} />
    </ShellPlace>
  );
}

function PasswordSignIn({ email, onSuccess }: SignInFormProps) {
  const { t } = useTranslation("auth");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The address of the last correct password that still needs a code, and whether its code is being asked.
  const [pending, setPending] = useState({ email, asksCode: false });

  if (pending.asksCode)
    return (
      <CodeStep
        email={pending.email!}
        onSuccess={onSuccess}
        onBack={(message) => {
          setPending({ ...pending, asksCode: false });
          setError(message);
        }}
      />
    );
  return (
    <form
      method="post"
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        setBusy(true);
        setError(null);
        try {
          const address = form.get("email") as string;
          const { needsCode } = await signIn(address, form.get("password") as string);
          if (needsCode) setPending({ email: address, asksCode: true });
          else await onSuccess();
        } catch (error) {
          setError(authErrorMessage(t, error));
        } finally {
          setBusy(false);
        }
      }}
    >
      <Field
        label={t("signIn.email")}
        name="email"
        type="email"
        autoComplete="email"
        defaultValue={pending.email}
        readOnly={!!email}
        required
        // eslint-disable-next-line jsx-a11y/no-autofocus -- the page holds only this form, so focus starts in it
        autoFocus={!email}
      />
      {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the page holds only this form, so focus starts in it */}
      <Field label={t("signIn.password")} name="password" type="password" autoComplete="current-password" required autoFocus={!!email} />
      <FormError message={error} focus />
      <SubmitButton busy={busy}>{t("signIn.submit")}</SubmitButton>
    </form>
  );
}

/** The second step of an account with two-factor on: one field for an authenticator code or a backup code. `onBack` returns to the password, with what to say there. */
function CodeStep({ email, onSuccess, onBack }: { email: string; onSuccess: SignInFormProps["onSuccess"]; onBack: (message: string | null) => void }) {
  const { t } = useTranslation("auth");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  return (
    <form
      method="post"
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const code = new FormData(e.currentTarget).get("code") as string;
        setBusy(true);
        setError(null);
        try {
          await signInWithCode(code);
          await onSuccess();
        } catch (error) {
          const message = codeErrorMessage(t, error);
          if (signInIsOver(error)) onBack(message);
          else setError(message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Field label={t("signIn.email")} name="email" type="email" autoComplete="email" defaultValue={email} readOnly />
      <Field
        label={t("signIn.code")}
        name="code"
        autoComplete="one-time-code"
        autoCapitalize="none"
        spellCheck={false}
        required
        // eslint-disable-next-line jsx-a11y/no-autofocus -- the step just opened asks only for this
        autoFocus
        aria-invalid={!!error}
        aria-describedby={error ? `${id}-error ${id}-hint` : `${id}-hint`}
      />
      <p id={`${id}-hint`} className="text-[13px] text-muted">
        {t("signIn.codeHint")}
      </p>
      <FormError message={error} id={`${id}-error`} focus />
      <SubmitButton busy={busy}>{t("signIn.submit")}</SubmitButton>
      <button type="button" className="min-h-11 text-sm font-medium text-accent hover:underline" onClick={() => onBack(null)}>
        {t("signIn.back")}
      </button>
    </form>
  );
}
