import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import type { Draft } from "./OpenDraft.tsx";

/** "Send…": the confirmation lists the version, the account and every recipient, and the review state; nothing leaves before "Send email". */
export function SendDraft({ d, latest: current, disabled }: { d: Draft; latest: Draft["versions"][number]; disabled: boolean }) {
  const { t } = useTranslation("deliverables");
  const format = useFormat();
  const [open, setOpen] = useState(false);
  // The version the person is confirming: pinned when the confirmation opens, so a newer one that arrives meanwhile is never sent unseen.
  const [pinned, setPinned] = useState(current);
  const latest = open ? pinned : current;
  const changed = open && current.version !== pinned.version;
  const send = useMutation(orpc.deliverables.send.mutationOptions({ onSuccess: () => setOpen(false) }));
  const content = latest.content!;
  const name = (by: { type: string; userId?: string } | null | undefined) =>
    by?.type === "user" && by.userId ? (d.names[by.userId] ?? t("someone")) : t("someone");
  const r = latest.review;
  const state =
    r?.state === "reviewed"
      ? t("sendReviewed", { name: name(r.by), time: format.time(r.at) })
      : r?.state === "changes"
        ? t("sendChanges", { name: name(r.by), time: format.time(r.at) })
        : latest.madeBy === "mailbox"
          ? t("sendNotReviewedGmail")
          : t("sendNotReviewed");
  const to = [
    { label: t("to"), list: content.to },
    { label: t("cc"), list: content.cc },
    { label: t("bcc"), list: content.bcc },
  ].filter((g) => g.list.length > 0);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        // What is on its way can't be taken back by closing.
        if (send.isPending) return;
        if (o) {
          send.reset();
          setPinned(current);
        }
        setOpen(o);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="secondary" disabled={disabled}>
          {t("send")}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle>{t("sendTitle")}</DialogTitle>
        <DialogDescription>{t("sendFrom", { version: latest.version, account: d.account })}</DialogDescription>
        <ul className="flex flex-col gap-1 rounded-xl bg-stripe p-3 text-[14px]">
          {to.map((g) =>
            g.list.map((address) => (
              <li key={`${g.label}-${address}`} className="break-all">
                <span className="mr-2 inline-block w-8 text-[13px] text-muted">{g.label}</span>
                {address}
              </li>
            )),
          )}
        </ul>
        <p className="text-[14px]">{state}</p>
        {changed && (
          <p role="alert" className="text-[14px] text-danger">
            {t("changedSince")}
          </p>
        )}
        {send.error && (
          <p role="alert" className="text-[14px] text-danger">
            {send.error.message}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <DialogClose asChild>
            <Button variant="ghost" disabled={send.isPending}>
              {t("keepEditing")}
            </Button>
          </DialogClose>
          <Button disabled={send.isPending || changed} onClick={() => send.mutate({ id: d.id, version: latest.version })}>
            {send.isPending ? t("sending") : t("sendEmail")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
