import shell from "#web-shell";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Field, FormError, SubmitButton } from "./AuthCard.tsx";
import { ShellPlace, useShellText } from "../shell/ShellPlace.tsx";
import {
  AuthCallError,
  authErrorMessage,
  codeErrorMessage,
  codesAreLocked,
  signIn,
  signInIsOver,
  signInWithCode,
  signInWithProvider,
} from "../../lib/auth-call.ts";
import { returnPath } from "../../lib/return-path.ts";

export type Provider = { id: string; name: string };
type SignInFormProps = {
  email?: string;
  onSuccess: () => Promise<void> | void;
  invitation?: string;
  returnTo?: string;
  /** The install's identity providers: a button each below the form. */
  providers?: Provider[];
  /** A provider sign-in that came back with Better Auth's error code. */
  failed?: { provider: string; error: string };
};

/** Better Auth's callback error codes that have words of their own: no link for this identity, no address from the provider, a person who is archived, and one with two-factor on (ours). A Map: the code is read from the address, and an object has a `constructor`. */
const providerErrors = new Map<string, "providerNotLinked" | "providerNoAddress" | "providerArchived" | "providerTwoFactor">([
  ["account_not_linked", "providerNotLinked"],
  ["email_not_found", "providerNoAddress"],
  ["signup_disabled", "providerNotLinked"],
  ["unable_to_create_session", "providerArchived"],
  ["two_factor_required", "providerTwoFactor"],
]);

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

function PasswordSignIn({ email, onSuccess, providers = [], returnTo, failed }: SignInFormProps) {
  const { t } = useTranslation("auth");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // What the provider's return said, until the next try.
  const [returned, setReturned] = useState(failed);
  const name = providers.find((p) => p.id === returned?.provider)?.name;
  const returnId = useId();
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
    <>
      {returned && name && (
        <p role="alert" id={returnId} className="mb-4 text-[13px] text-danger">
          {t(`signIn.${providerErrors.get(returned.error) ?? "providerFailed"}`, { name })}
        </p>
      )}
      <form
        method="post"
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          setBusy(true);
          setError(null);
          setReturned(undefined);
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
          // The alert is already there as the page loads, when a screen reader may not read it.
          aria-describedby={returned && name ? returnId : undefined}
        />
        {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the page holds only this form, so focus starts in it */}
        <Field label={t("signIn.password")} name="password" type="password" autoComplete="current-password" required autoFocus={!!email || ended} />
        <FormError message={error} focus={!ended} />
        <SubmitButton busy={busy}>{t("signIn.submit")}</SubmitButton>
      </form>
      <ProviderButtons
        providers={providers}
        onContinue={async (provider) => {
          setError(null);
          setReturned(undefined);
          const redirect = returnPath(returnTo);
          // Better Auth adds `&error=<code>` to the page it comes back to when the provider sign-in fails.
          const back = `/login?provider=${provider.id}${redirect ? `&redirect=${encodeURIComponent(redirect)}` : ""}`;
          try {
            await signInWithProvider(provider.id, redirect ?? "/", back);
          } catch (error) {
            // No answer and too many tries have words of their own; for any other, the provider didn't start.
            const known = !(error instanceof AuthCallError) || error.status === 0 || error.status === 429;
            setError(known ? authErrorMessage(t, error) : t("signIn.providerFailed", { name: provider.name }));
          }
        }}
      />
    </>
  );
}

/** Below a form: a button for each of the install's identity providers, none without one. */
export function ProviderButtons({ providers, onContinue }: { providers: Provider[]; onContinue: (provider: Provider) => Promise<void> }) {
  const { t } = useTranslation("auth");
  if (!providers.length) return null;
  return (
    <div className="mt-4 space-y-3">
      <p className="flex items-center gap-3 text-[13px] text-muted before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
        {t("signIn.or")}
      </p>
      {providers.map((provider) => (
        <button
          key={provider.id}
          type="button"
          className="min-h-11 w-full rounded-xl border border-input bg-bg px-4 py-2.5 text-[15px] font-medium transition hover:bg-hover"
          onClick={() => onContinue(provider)}
        >
          {t("signIn.continueWith", { name: provider.name })}
          {provider.id === "microsoft" && " "}
          {provider.id === "microsoft" && <span className="block text-[13px] font-normal text-muted">{t("signIn.workOrSchool")}</span>}
        </button>
      ))}
    </div>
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
