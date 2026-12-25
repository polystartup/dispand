import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { AuthCard, Field, FormError, SubmitButton } from "../components/auth/AuthCard.tsx";
import { SignInForm } from "../components/auth/SignInForm.tsx";
import { api } from "../lib/api.ts";
import { signIn, signOut } from "../lib/auth-call.ts";
import { useHydratedMark } from "../lib/hydrated-mark.ts";

const secondary = "mt-4 min-h-11 text-sm font-medium text-accent hover:underline";
type Preview = Awaited<ReturnType<typeof api.workspace.invitation>>;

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

/** `enrollsAccounts`: whether this server makes accounts (`auth.status`); without it, only sign-in is offered. */
export function Recipient({
  token,
  email,
  enrollsAccounts,
  refresh,
}: {
  token: string | null;
  email: string | null;
  enrollsAccounts: boolean;
  refresh: () => void;
}) {
  useHydratedMark();
  const { t } = useTranslation("auth");
  const [register, setRegister] = useState(false);
  const [address, setAddress] = useState("");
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
    setRegister(wantRegistration);
    setAddress("");
    setError(null);
  }

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("error.other"));
    } finally {
      setBusy(false);
    }
  }

  function content() {
    if (token === null) return <p role="status">{t("invitation.loading")}</p>;
    if (!valid) return <FormError message={t("invitation.invalid")} />;
    if (accepted) return <Accepted notJoined={accepted} signInAs={needsLogin ? address : undefined} onSignedIn={() => setNeedsLogin(false)} />;
    if (!email && !register)
      return (
        <>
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
          <>
            <Details preview={preview.data} />
            <form
              className="space-y-4"
              method="post"
              onSubmit={(event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                void act(async () => {
                  let joined: { workspaces: { workspaceId: string }[] };
                  if (email) joined = await api.workspace.acceptInvitation({ token });
                  else {
                    const password = form.get("password") as string;
                    joined = await api.workspace.registerInvitation({ token, email: address, name: form.get("name") as string, password });
                    // Registration consumed the link. Retry only sign-in if it fails.
                    try {
                      await signIn(address, password);
                    } catch {
                      setNeedsLogin(true);
                    }
                  }
                  setAccepted(preview.data.workspaces.filter((w) => !joined.workspaces.some((j) => j.workspaceId === w.workspaceId)));
                });
              }}
            >
              {!email && (
                <>
                  <Field label={t("setup.name")} name="name" autoComplete="name" required maxLength={200} />
                  <Field label={t("setup.password")} name="password" type="password" autoComplete="new-password" minLength={8} maxLength={128} required />
                </>
              )}
              <SubmitButton busy={busy}>{t(email ? "invitation.accept" : "invitation.createAccept")}</SubmitButton>
            </form>
          </>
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
