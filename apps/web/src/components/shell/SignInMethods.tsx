import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";
import { authErrorMessage, goTo, linkedProviders, sessionIsOld, signOut, unlinkProvider } from "../../lib/auth-call.ts";
import { useFormat } from "../../lib/format.ts";
import { FormError } from "../auth/AuthCard.tsx";
import { PasswordForm } from "./PasswordForm.tsx";

/** What the provider's return said (`/profile?linked=<id>` or `/profile?link=<id>&error=<code>`), and the address Better Auth was asked to confirm. */
export type LinkReturn = { provider: string; error?: string; email: string };

const LINKED = ["linked-providers"];

/** Better Auth's link refusals that have words of their own: an address it didn't confirm, and an identity that belongs to another account. */
const returnText = (error: string | undefined) =>
  !error
    ? "linkedNow"
    : error === "unable_to_link_account" || error === "email_does_not_match"
      ? "unconfirmed"
      : error === "account_already_linked_to_different_user"
        ? "taken"
        : "notLinkedNow";

/** Runs what takes the person away from Your profile, once they agree to lose the backup codes it may show. The page's own blocker asks without it. */
type Leave = (go: () => void) => void;
const goNow: Leave = (go) => go();

/** Sign-in methods, in Your profile: the password, then each provider this install offers, linked or not. */
export function SignInMethods({ returned, onLeave = goNow }: { returned?: LinkReturn; onLeave?: Leave }) {
  const { t } = useTranslation(["shell", "auth"]);
  const { date } = useFormat();
  const offered = useQuery(orpc.auth.status.queryOptions()).data?.providers ?? [];
  const linked = useQuery({ queryKey: LINKED, queryFn: linkedProviders, gcTime: 0, retry: false });
  const back = offered.find((p) => p.id === returned?.provider);
  // Anyone can write `?linked=` in a link: only the account itself says a provider is linked.
  const said = returned && (returned.error || linked.data?.some((l) => l.provider === returned.provider));
  return (
    <section aria-labelledby="sign-in-methods" className="space-y-3 pt-4">
      <h3 id="sign-in-methods" className="text-[15px] font-semibold">
        {t("signInMethods.title")}
      </h3>
      {/* A live region that exists before its text, so it is read. */}
      <p role="status" className="text-[13px] text-muted empty:hidden">
        {back && said && t(`signInMethods.${returnText(returned.error)}`, { provider: back.name, email: returned.email })}
      </p>
      <div>
        <p className="text-[14px] font-medium">{t("signInMethods.password")}</p>
        <PasswordForm />
      </div>
      {offered.length > 0 && !linked.data && linked.isError && <FormError message={t("signInMethods.loadFailed")} />}
      {offered.map((provider) => {
        if (!linked.data) return null;
        const row = linked.data.find((l) => l.provider === provider.id);
        return row ? (
          <div key={provider.id} className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[14px]">{t("signInMethods.linked", { provider: provider.name, date: date(row.since) })}</p>
            <Unlink name={provider.name} accountId={row.accountId} onLeave={onLeave} />
          </div>
        ) : (
          <div key={provider.id} className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[14px]">
              {t("signInMethods.notLinked", { provider: provider.name })}
              {provider.id === "microsoft" && <span className="block text-[13px] text-muted">{t("auth:signIn.workOrSchool")}</span>}
            </p>
            <Link id={provider.id} name={provider.name} onLeave={onLeave} />
          </div>
        );
      })}
    </section>
  );
}

/** The password asked before the browser goes to the provider; a wrong one is said under the field and the dialog stays. */
function Link({ id, name, onLeave }: { id: string; name: string; onLeave: Leave }) {
  const { t } = useTranslation(["shell", "common"]);
  const [open, setOpen] = useState(false);
  const field = useId();
  const start = useMutation(orpc.profile.linkProvider.mutationOptions({ onSuccess: ({ url }) => onLeave(() => goTo(url)) }));
  const error = start.error && (start.error as { code?: string }).code === "FORBIDDEN" ? t("signInMethods.wrongPassword") : start.error?.message;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        start.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">{t("signInMethods.link", { provider: name })}</Button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>{t("signInMethods.linkTitle", { provider: name })}</DialogTitle>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!start.isPending) start.mutate({ provider: id as "google", password: new FormData(e.currentTarget).get("password") as string });
          }}
        >
          <label htmlFor={field} className="block text-[13px] font-medium text-muted">
            {t("signInMethods.password")}
          </label>
          <Input
            id={field}
            name="password"
            type="password"
            autoComplete="current-password"
            required
            // eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the field just opened
            autoFocus
            aria-invalid={!!error}
            aria-describedby={error ? `${field}-error` : undefined}
          />
          <FormError message={error ?? null} id={`${field}-error`} />
          <div className="flex flex-wrap justify-end gap-2">
            <DialogClose asChild>
              <Button type="button" variant="outline">
                {t("common:actions.cancel")}
              </Button>
            </DialogClose>
            <Button type="submit" aria-disabled={start.isPending}>
              {start.isPending ? t("signInMethods.checking") : t("signInMethods.continue", { provider: name })}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Asks before unlinking. Better Auth refuses when the session is over a day old: then the way is to sign in again. */
function Unlink({ name, accountId, onLeave }: { name: string; accountId: string; onLeave: Leave }) {
  const { t } = useTranslation(["shell", "common"]);
  const { t: authText } = useTranslation("auth");
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const remove = useMutation({
    mutationFn: () => unlinkProvider(accountId),
    onSuccess: () => {
      setOpen(false);
      return client.resetQueries({ queryKey: LINKED });
    },
  });
  const leave = useMutation({ mutationFn: () => signOut() });
  const old = sessionIsOld(remove.error);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        remove.reset();
        leave.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" aria-label={t("signInMethods.unlinkConfirm", { provider: name })}>
          {t("signInMethods.unlink")}
        </Button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>{t("signInMethods.unlinkTitle", { provider: name })}</DialogTitle>
        {remove.error && <FormError message={old ? t("signInMethods.tooOld") : authErrorMessage(authText, remove.error)} />}
        {leave.isError && <FormError message={t("account.signOutFailed")} />}
        <div className="flex flex-wrap justify-end gap-2">
          <DialogClose asChild>
            <Button type="button" variant="outline">
              {t("common:actions.cancel")}
            </Button>
          </DialogClose>
          {old ? (
            <Button onClick={() => onLeave(() => leave.mutate())}>{t("signInMethods.signOut")}</Button>
          ) : (
            <Button variant="destructive" aria-disabled={remove.isPending} onClick={() => !remove.isPending && remove.mutate()}>
              {remove.isPending ? t("signInMethods.unlinking") : t("signInMethods.unlinkConfirm", { provider: name })}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
