import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { orpc } from "../../lib/api.ts";
import { type LinkReturn, SignInMethods } from "./SignInMethods.tsx";
import { TwoFactorForm } from "./TwoFactorForm.tsx";

const MAX = 1000;

/** What the person knows and can answer: one text, shown to agents in every workspace they belong to. */
export function ProfileDialog({
  open,
  onOpenChange,
  returnFocus,
  returned,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocus?: () => void;
  /** Where a provider's link just ended: what to say about it. */
  returned?: LinkReturn;
}) {
  const { t } = useTranslation("shell");
  const codesShown = useRef(false);
  const onCodes = useCallback((shown: boolean) => void (codesShown.current = shown), []);
  // Leaving loses the backup codes on the page, so it asks first; staying gives the focus back to where it was.
  const [leaving, setLeaving] = useState(false);
  const before = useRef<Element>(null);
  const go = useRef<() => void>(null);
  const leave = (next: () => void) => {
    if (!codesShown.current) return next();
    before.current = document.activeElement;
    go.current = next;
    setLeaving(true);
  };
  const change = (next: boolean) => (next ? onOpenChange(true) : leave(() => onOpenChange(false)));
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        onCloseAutoFocus={(event) => {
          if (returnFocus) {
            event.preventDefault();
            returnFocus();
          }
        }}
      >
        <DialogTitle>{t("profile.title")}</DialogTitle>
        <DialogDescription>{t("profile.hint")}</DialogDescription>
        <ProfileForm onDone={() => change(false)} />
        <SignInMethods returned={returned} onLeave={leave} />
        <TwoFactorForm onCodes={onCodes} />
        <Dialog open={leaving} onOpenChange={setLeaving}>
          <DialogContent onCloseAutoFocus={() => (before.current as HTMLElement | null)?.focus()}>
            <DialogTitle>{t("twoFactor.leaveTitle")}</DialogTitle>
            <DialogDescription>{t("twoFactor.leaveText")}</DialogDescription>
            <div className="flex flex-wrap justify-end gap-2">
              <DialogClose asChild>
                <Button variant="outline">{t("twoFactor.stay")}</Button>
              </DialogClose>
              <Button
                variant="destructive"
                onClick={() => {
                  setLeaving(false);
                  go.current?.();
                }}
              >
                {t("twoFactor.leave")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
  );
}

/** Mounted only while the dialog is open, and shows only what this opening read successfully: the profile of whoever is signed in now, never a cached one. */
function ProfileForm({ onDone }: { onDone: () => void }) {
  const { t, i18n } = useTranslation(["shell", "common"]);
  const query = useQuery(orpc.profile.get.queryOptions());
  const current = { ...query, data: query.isFetchedAfterMount && query.isSuccess ? query.data : undefined };
  // What is typed, once editing; until then the field shows the saved text.
  const [typed, setTyped] = useState<string | null>(null);
  const save = useMutation(orpc.profile.update.mutationOptions({ onSuccess: onDone }));
  const value = typed ?? current.data?.description ?? "";
  // The server trims before it counts.
  const count = value.trim().length;
  const tooLong = count > MAX;
  const number = new Intl.NumberFormat(i18n.language);
  return (
    <>
      <Textarea
        aria-label={t("profile.title")}
        value={value}
        disabled={!current.data}
        onChange={(e) => setTyped(e.target.value)}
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
      <div className="flex justify-end gap-2">
        <DialogClose asChild>
          <Button variant="outline">{t("common:actions.cancel")}</Button>
        </DialogClose>
        <SaveButton type="button" pending={save.isPending} disabled={!current.data || tooLong} onClick={() => save.mutate({ description: value })}>
          {t("common:actions.save")}
        </SaveButton>
      </div>
    </>
  );
}
