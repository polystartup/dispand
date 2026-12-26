import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { AuthCard, Field, FormError, SubmitButton } from "../components/auth/AuthCard.tsx";
import { type Provider, ProviderButtons, SignInForm } from "../components/auth/SignInForm.tsx";
import { api } from "../lib/api.ts";
import { goTo, signIn, signOut } from "../lib/auth-call.ts";
import { useHydratedMark } from "../lib/hydrated-mark.ts";

const secondary = "mt-4 min-h-11 text-sm font-medium text-accent hover:underline";
type Preview = Awaited<ReturnType<typeof api.workspace.invitation>>;
type ProviderId = Parameters<typeof api.workspace.invitationProvider>[0]["provider"];
/** What a provider came back with for an invitation, and the callback's error code when it refused. */
export type Returned = NonNullable<Awaited<ReturnType<typeof api.workspace.invitationReturn>>> & { error?: string };

/** The callback's codes for an address the provider didn't confirm: not marked verified, or another one. */
const MISMATCH = ["unable_to_link_account", "email_does_not_match"];
/** Those that lead to the sign-in form, and what it says then: the address, or the provider's identity, has an account already. A Map: the code is read from the address. */
const HAS_ACCOUNT = new Map<string | undefined, "accountExists" | "providerTaken">([
  ["account_exists", "accountExists"],
  ["account_already_linked_to_different_user", "providerTaken"],
]);

/** The workspaces' names, in the page's language. */
const names = (list: { workspaceName: string }[], language: string) => new Intl.ListFormat(language).format(list.map((w) => w.workspaceName));

function Details({ preview }: { preview: Preview }) {
  const { t, i18n } = useTranslation("auth");
  const kept = (role: Preview["role"] | null) =>
    role && <span className="block text-sm font-normal text-muted">{t("invitation.kept", { role: t(`invitation.${role}`) })}</span>;
  const [only] = preview.workspaces;
  const details: [string, ReactNode][] = [
    [t("invitation.inviter"), preview.inviterName],
    [t("invitation.organization"), preview.organizationName],
    ...(preview.workspaces.length === 1
      ? ([
          [t("invitation.workspace"), only!.workspaceName],
          [
            t("invitation.role"),
            <>
              {t(`invitation.${only!.role}`)}
              {kept(only!.currentRole)}
            </>,
          ],
        ] as [string, ReactNode][])
      : ([
          [
            t("invitation.workspaces"),
            <ul key="workspaces" className="grid gap-2">
              {preview.workspaces.map((w) => (
                <li key={w.workspaceId}>
                  <span>{w.workspaceName}</span>
                  <span className="font-normal text-muted"> · {t(`invitation.${w.role}`)}</span>
                  {kept(w.currentRole)}
                </li>
              ))}
            </ul>,
          ],
        ] as [string, ReactNode][])),
  ];
  return (
    <>
      <dl className="mb-5 grid gap-3">
        {details.map(([label, value]) => (
          <div key={label}>
            <dt className="text-sm text-muted">{label}</dt>
            <dd className="break-words font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      {only?.role === "reader" && preview.workspaces.length === 1 && <p className="mb-5 text-sm text-muted">{t("invitation.readerNote")}</p>}
      {preview.deleted.length > 0 && <p className="mb-5 text-sm text-muted">{t("invitation.deleted", { names: names(preview.deleted, i18n.language) })}</p>}
    </>
  );
}

/** Accepted: the reviewed workspaces not joined named, and a sign-in when registration's own failed (`signInAs`). */
function Accepted({ notJoined, signInAs, onSignedIn }: { notJoined: { workspaceName: string }[]; signInAs?: string; onSignedIn: () => void }) {
  const { t, i18n } = useTranslation("auth");
  return (
    <>
      <p role="status">{t("invitation.accepted")}</p>
      {notJoined.length > 0 && <p className="mt-2 text-sm text-muted">{t("invitation.notJoined", { names: names(notJoined, i18n.language) })}</p>}
      {signInAs !== undefined ? (
        <>
          <p className="my-3 text-sm text-muted">{t("invitation.signInAgain")}</p>
          <SignInForm email={signInAs} onSuccess={onSignedIn} />
        </>
      ) : (
        <p className="mt-2 text-sm text-muted">{t("invitation.next")}</p>
      )}
    </>
  );
}

/** Why what a provider came back with isn't enough, above a form. */
const Refusal = ({ message }: { message: string }) => (
  <p role="alert" className="mb-4 text-[13px] text-danger">
    {message}
  </p>
);

/** What the invitation gives, and the button that accepts it; for a new account (`newAccount`), its form and the providers it may start from. */
function Review({
  preview,
  newAccount,
  busy,
  onAccept,
  onContinue,
}: {
  preview: Preview;
  newAccount?: { address: string; step?: Returned; refusal: string | null; providers: Provider[] };
  busy: boolean;
  onAccept: (form: FormData) => void;
  onContinue: (provider: Provider) => Promise<void>;
}) {
  const { t } = useTranslation("auth");
  const step = newAccount?.step;
  return (
    <>
      <Details preview={preview} />
      {newAccount?.refusal && <Refusal message={newAccount.refusal} />}
      <form
        className="space-y-4"
        method="post"
        onSubmit={(event) => {
          event.preventDefault();
          onAccept(new FormData(event.currentTarget));
        }}
      >
        {newAccount && (
          <>
            {step && <Field label={t("signIn.email")} name="email" type="email" autoComplete="username" value={newAccount.address} readOnly />}
            <Field label={t("setup.name")} name="name" autoComplete="name" defaultValue={step?.name ?? undefined} required maxLength={200} />
            <Field label={t("setup.password")} name="password" type="password" autoComplete="new-password" minLength={8} maxLength={128} required />
          </>
        )}
        <SubmitButton busy={busy}>{t(newAccount ? "invitation.createAccept" : "invitation.accept")}</SubmitButton>
      </form>
      {newAccount && !step?.confirmed && <ProviderButtons providers={newAccount.providers} onContinue={onContinue} />}
    </>
  );
}

/** Back from a provider: reads which invitation this browser left from (the address doesn't say), and hands it to `onReturn`. */
export function ProviderReturn({ error, onReturn }: { error?: string; onReturn: (returned: Returned) => void }) {
  const { t } = useTranslation("auth");
  const [lost, setLost] = useState(false);
  useEffect(() => {
    api.workspace.invitationReturn().then(
      (step) => (step ? onReturn({ ...step, error }) : setLost(true)),
      () => setLost(true),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, as the page opens
  }, []);
  return (
    <AuthCard title={t("invitation.title")} subtitle={t("invitation.subtitle")}>
      {lost ? <FormError message={t("invitation.returnLost")} /> : <p role="status">{t("invitation.loading")}</p>}
    </AuthCard>
  );
}

/** Why a provider's return isn't enough to make the account, in the page's words; null when it is. */
function refusalText(t: TFunction<"auth">, providers: Provider[], returned: Returned | undefined) {
  if (!returned || returned.confirmed) return null;
  const { error, email } = returned;
  const provider = providers.find((p) => p.id === returned.provider)?.name ?? returned.provider;
  const words = HAS_ACCOUNT.get(error) ?? (MISMATCH.includes(error ?? "") ? "providerMismatch" : "providerFailed");
  return t(`invitation.${words}`, { provider, name: provider, email });
}

/**
 * `enrollsAccounts`: whether this server makes accounts (`auth.status`); without it, only sign-in is offered.
 * `providers`: the identity providers a new account may start from; `returned`: what one just came back with.
 */
export function Recipient({
  token,
  email,
  enrollsAccounts,
  refresh,
  providers = [],
  returned,
}: {
  token: string | null;
  email: string | null;
  enrollsAccounts: boolean;
  refresh: () => void;
  providers?: Provider[];
  returned?: Returned;
}) {
  useHydratedMark();
  const { t } = useTranslation("auth");
  // The provider's return, until the person goes back to sign-in.
  const [step, setStep] = useState(HAS_ACCOUNT.has(returned?.error) ? undefined : returned);
  const [register, setRegister] = useState(!!step);
  const [address, setAddress] = useState(step?.email ?? "");
  // Why the provider's return isn't enough, until the next try.
  const [refusal, setRefusal] = useState(() => refusalText(t, providers, returned));
  // Once accepted: the reviewed workspaces not joined (withdrawn or deleted since the review), to name.
  const [accepted, setAccepted] = useState<{ workspaceName: string }[]>();
  const [needsLogin, setNeedsLogin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = token !== null && /^[A-Za-z0-9_-]{43}$/.test(token);
  const preview = useQuery({
    queryKey: ["invitation", token, email, address],
    queryFn: () => (email ? api.workspace.invitation({ token: token! }) : api.workspace.registrationPreview({ token: token!, email: address })),
    enabled: valid && !accepted && Boolean(email || address),
    retry: false,
    gcTime: 0,
  });

  function changeMode(wantRegistration: boolean) {
    setStep(undefined);
    setRefusal(null);
    setRegister(wantRegistration);
    setAddress("");
    setError(null);
  }

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setRefusal(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("error.other"));
    } finally {
      setBusy(false);
    }
  }

  async function accept(token: string, reviewed: Preview, form: FormData) {
    let joined: { workspaces: { workspaceId: string }[] };
    if (email) joined = await api.workspace.acceptInvitation({ token });
    else {
      const password = form.get("password") as string;
      joined = await api.workspace.registerInvitation({
        token,
        email: address,
        name: form.get("name") as string,
        password,
        ...(step?.confirmed && { provider: step.provider }),
      });
      // Registration consumed the link. Retry only sign-in if it fails.
      try {
        await signIn(address, password);
      } catch {
        setNeedsLogin(true);
      }
    }
    setAccepted(reviewed.workspaces.filter((w) => !joined.workspaces.some((j) => j.workspaceId === w.workspaceId)));
  }

  function content() {
    if (token === null) return <p role="status">{t("invitation.loading")}</p>;
    if (!valid) return <FormError message={t("invitation.invalid")} />;
    if (accepted) return <Accepted notJoined={accepted} signInAs={needsLogin ? address : undefined} onSignedIn={() => setNeedsLogin(false)} />;
    if (!email && !register)
      return (
        <>
          {refusal && <Refusal message={refusal} />}
          <SignInForm invitation={token} onSuccess={refresh} />
          {enrollsAccounts && (
            <button className={secondary} type="button" onClick={() => changeMode(true)}>
              {t("invitation.create")}
            </button>
          )}
        </>
      );
    if (!email && !address)
      return (
        <>
          <form
            className="space-y-4"
            method="post"
            onSubmit={(event) => {
              event.preventDefault();
              setAddress((new FormData(event.currentTarget).get("email") as string).trim());
            }}
          >
            {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the page holds only this form, so focus starts in it */}
            <Field label={t("signIn.email")} name="email" type="email" autoComplete="email" required autoFocus />
            <SubmitButton busy={false}>{t("invitation.review")}</SubmitButton>
          </form>
          <button className={secondary} type="button" onClick={() => changeMode(false)}>
            {t("signIn.submit")}
          </button>
        </>
      );
    return (
      <>
        {preview.isPending && <p role="status">{t("invitation.loading")}</p>}
        {preview.isError && <FormError message={preview.error.message} />}
        {preview.isSuccess && (
          <Review
            preview={preview.data}
            newAccount={email ? undefined : { address, step, refusal, providers }}
            busy={busy}
            onAccept={(form) => void act(() => accept(token, preview.data, form))}
            onContinue={(provider) =>
              act(async () => goTo((await api.workspace.invitationProvider({ token, email: address, provider: provider.id as ProviderId })).url))
            }
          />
        )}
        <FormError message={error} />
        {email ? (
          <button
            className={secondary}
            type="button"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await signOut();
                refresh();
              })
            }
          >
            {t("invitation.switch")}
          </button>
        ) : (
          <button className={secondary} type="button" disabled={busy} onClick={() => changeMode(false)}>
            {t("signIn.submit")}
          </button>
        )}
      </>
    );
  }

  return (
    <AuthCard title={t("invitation.title")} subtitle={email ? t("invitation.as", { email }) : t("invitation.subtitle")}>
      {content()}
    </AuthCard>
  );
}
