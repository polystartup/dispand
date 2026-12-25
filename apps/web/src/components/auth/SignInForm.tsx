import shell from "#web-shell";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Field, FormError, SubmitButton } from "./AuthCard.tsx";
import { ShellPlace, useShellText } from "../shell/ShellPlace.tsx";
import { authErrorMessage, codeErrorMessage, codesAreLocked, signIn, signInIsOver, signInWithCode } from "../../lib/auth-call.ts";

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
  // Whether the code step ended by itself: only the password is left to type again.
  const [ended, setEnded] = useState(false);

  if (pending.asksCode)
    return (
      <CodeStep
        email={pending.email!}
        onSuccess={onSuccess}
        onBack={(message) => {
          setPending({ ...pending, asksCode: false });
          setError(message);
          setEnded(!!message);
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
        setEnded(false);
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
        autoFocus={!email && !ended}
      />
      {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the page holds only this form, so focus starts in it */}
      <Field label={t("signIn.password")} name="password" type="password" autoComplete="current-password" required autoFocus={!!email || ended} />
      <FormError message={error} focus={!ended} />
      <SubmitButton busy={busy}>{t("signIn.submit")}</SubmitButton>
    </form>
  );
}

/** The second step of an account with two-factor on: one field for an authenticator code or a backup code. `onBack` returns to the password, with what to say there. */
function CodeStep({ email, onSuccess, onBack }: { email: string; onSuccess: SignInFormProps["onSuccess"]; onBack: (message: string | null) => void }) {
  const { t } = useTranslation("auth");
  const [error, setError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  return (
    <form
      method="post"
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError(null);
        try {
          await signInWithCode(field.current!.value);
          await onSuccess();
        } catch (error) {
          const message = codeErrorMessage(t, error);
          if (signInIsOver(error)) return onBack(message);
          setError(message);
          setLocked(codesAreLocked(error));
          field.current?.focus();
          field.current?.select();
        } finally {
          setBusy(false);
        }
      }}
    >
      <div>
        <h2 className="text-[17px] font-semibold">{t("signIn.codeTitle")}</h2>
        <p className="mt-1 text-[14px] text-muted wrap-anywhere">{t("signIn.codeAs", { email })}</p>
      </div>
      <Field
        ref={field}
        label={t("signIn.code")}
        name="code"
        inputMode="text"
        autoComplete="one-time-code"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        required
        // eslint-disable-next-line jsx-a11y/no-autofocus -- the step just opened asks only for this
        autoFocus
        aria-invalid={!!error}
        aria-describedby={error ? `${id}-error ${id}-hint` : `${id}-hint`}
      />
      <FormError message={error} id={`${id}-error`} />
      <div className="space-y-1 text-[13px] text-muted">
        <p id={`${id}-hint`}>
          {t("signIn.codeHint")}
          {!locked && ` ${t("signIn.codeLost")}`}
        </p>
        <p>{t("signIn.codeNone")}</p>
      </div>
      <SubmitButton busy={busy} busyLabel={t("signIn.codeChecking")}>
        {t("signIn.submit")}
      </SubmitButton>
      <button
        type="button"
        aria-disabled={busy}
        className="min-h-11 text-sm font-medium text-accent hover:underline"
        // Not while a code is checked: it would still sign them in.
        onClick={() => !busy && onBack(null)}
      >
        {t("signIn.back")}
      </button>
    </form>
  );
}
