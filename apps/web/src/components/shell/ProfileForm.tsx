import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { orpc } from "../../lib/api.ts";
import { type LinkReturn, SignInMethods } from "./SignInMethods.tsx";
import { TwoFactorForm } from "./TwoFactorForm.tsx";

const MAX = 1000;

/** Asks before leaving the backup codes on screen: they are never shown again. */
export function LeaveCodes({
  open,
  onStay,
  onLeave,
  onCloseAutoFocus,
}: {
  open: boolean;
  onStay: () => void;
  onLeave: () => void;
  onCloseAutoFocus?: () => void;
}) {
  const { t } = useTranslation("shell");
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onStay()}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogTitle>{t("twoFactor.leaveTitle")}</DialogTitle>
        <DialogDescription>{t("twoFactor.leaveText")}</DialogDescription>
        <div className="flex flex-wrap justify-end gap-2">
          <DialogClose asChild>
            <Button variant="outline">{t("twoFactor.stay")}</Button>
          </DialogClose>
          <Button variant="destructive" onClick={onLeave}>
            {t("twoFactor.leave")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Your profile where no page can show it (no workspace left, or the organization refused): the description and the
 * sign-in methods, as the page holds them; Notifications needs a workspace. `returned`: what a provider link just came back with.
 */
export function ProfileDialog({
  open,
  onOpenChange,
  returnFocus,
  returned,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocus: () => void;
  returned?: LinkReturn;
}) {
  const { t } = useTranslation("shell");
  const [codesShown, setCodesShown] = useState(false);
  // Leaving loses the backup codes on the page, so it asks first; staying gives the focus back to where it was.
  const [leaving, setLeaving] = useState(false);
  const before = useRef<Element>(null);
  const go = useRef<() => void>(null);
  const leave = (next: () => void) => {
    if (!codesShown) return next();
    before.current = document.activeElement;
    go.current = next;
    setLeaving(true);
  };
  const change = (next: boolean) => (next ? onOpenChange(true) : leave(() => onOpenChange(false)));
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocus();
        }}
      >
        <DialogTitle>{t("profile.title")}</DialogTitle>
        <DialogDescription>{t("profile.hint")}</DialogDescription>
        <ProfileForm />
        <SignInMethods returned={returned} onLeave={leave} />
        <TwoFactorForm onCodes={setCodesShown} />
        <LeaveCodes
          open={leaving}
          onStay={() => setLeaving(false)}
          onLeave={() => {
            setLeaving(false);
            go.current?.();
          }}
          onCloseAutoFocus={() => (before.current as HTMLElement | null)?.focus()}
        />
      </DialogContent>
    </Dialog>
  );
}

/**
 * What the person knows and can answer: one text, shown to agents in every workspace they belong to. Shows only what
 * this page read once it opened: the profile of whoever is signed in now, never a cached one.
 */
export function ProfileForm() {
  const { t, i18n } = useTranslation(["shell", "common"]);
  const id = useId();
  const query = useQuery(orpc.profile.get.queryOptions());
  const current = { ...query, data: query.isFetchedAfterMount && query.isSuccess ? query.data : undefined };
  // What is typed, once editing; until then the field shows the saved text.
  const [typed, setTyped] = useState<string | null>(null);
  const save = useMutation(orpc.profile.update.mutationOptions());
  const value = typed ?? current.data?.description ?? "";
  // The server trims before it counts.
  const count = value.trim().length;
  const tooLong = count > MAX;
  const number = new Intl.NumberFormat(i18n.language);
  return (
    <section className="space-y-2">
      <label htmlFor={id} className="block text-[15px] font-medium">
        {t("profile.description")}
      </label>
      <Textarea
        id={id}
        value={value}
        disabled={!current.data}
        onChange={(e) => {
          setTyped(e.target.value);
          save.reset();
        }}
        aria-invalid={tooLong}
        rows={6}
      />
      <p className={`text-right text-[13px] ${tooLong ? "text-danger" : "text-muted"}`}>
        {t("profile.counter", { used: number.format(count), max: number.format(MAX) })}
      </p>
      {(current.error ?? save.error) && (
        <p role="alert" className="text-[13px] text-danger">
          {(current.error ?? save.error)!.message}
        </p>
      )}
      <div className="flex items-center justify-end gap-3">
        <p role="status" className="text-[13px] text-muted">
          {save.isSuccess ? t("profile.saved") : ""}
        </p>
        <SaveButton type="button" pending={save.isPending} disabled={!current.data || tooLong} onClick={() => save.mutate({ description: value })}>
          {t("common:actions.save")}
        </SaveButton>
      </div>
    </section>
  );
}
