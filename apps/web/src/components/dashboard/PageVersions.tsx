import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { managerPage, tableIdsOf, type Powers } from "@dispand/domain/pages/powers";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { managesWorkspace } from "../../lib/roles.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { PagePowers } from "../questions/PageProposal.tsx";

/**
 * The kept versions of a page an agent built, and going back to one: what it may do is told first, as on the card that
 * approved it, because using it is approving it. `previous` opens on the one before the latest. It never runs the page.
 */
export function PageVersions({
  page,
  previous,
  onClose,
  onRestored,
  onCloseAutoFocus,
}: {
  page: { id: string; title: string };
  previous?: boolean;
  onClose: () => void;
  /** With the version this made, once the page is read again. */
  onRestored?: (version: number) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const { t } = useTranslation(["dashboard", "common"]);
  const format = useFormat();
  const read = useQuery({ ...orpc.pages.versions.queryOptions({ input: { id: page.id } }), gcTime: 0 });
  // The choice stays as it was made while what that version may do is read again: the server refuses it once `latest` isn't.
  // Null: they choose from the list.
  const [picked, setPicked] = useState<{ version: number; latest: number } | null | undefined>(previous ? undefined : null);
  const versions = read.data?.versions ?? [];
  const [latest, before] = versions;
  if (picked === undefined && latest && before) setPicked({ version: before.version, latest: latest.version });
  const chosen = versions.find((v) => v.version === picked?.version);
  const restore = useMutation(
    orpc.pages.restore.mutationOptions({
      onSuccess: ({ version }) => {
        onRestored?.(version);
        onClose();
      },
      // Maybe another version came in: they choose again, from the list read again.
      onError: () => {
        setPicked(null);
        void read.refetch();
      },
    }),
  );
  const names = read.data?.names ?? {};
  const tableGone = chosen && tableIdsOf((chosen.page.input as { powers: Powers }).powers).some((id) => !names[id]);
  // One with manager rights is a manager's to bring back: the server refuses anyone else.
  const managing = managesWorkspace(useWorkspaces().current?.role);
  const managersOnly = !!chosen && managerPage((chosen.page.input as { powers: Powers }).powers) && !managing;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        {chosen ? (
          <>
            <DialogTitle>{t("versions.useTitle", { date: format.dateTime(chosen.createdAt) })}</DialogTitle>
            <DialogDescription>{t("versions.useText")}</DialogDescription>
            <PagePowers page={chosen.page} names={names} />
            {tableGone && <p className="text-[14px]">{t("page.tableGone")}</p>}
            {managersOnly && <p className="text-[14px]">{t("versions.managersOnly")}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <DialogClose asChild>
                <Button variant="outline">{t("common:actions.cancel")}</Button>
              </DialogClose>
              <Button disabled={restore.isPending || managersOnly} onClick={() => restore.mutate({ id: page.id, ...picked! })}>
                {t("versions.use")}
              </Button>
            </div>
          </>
        ) : (
          <>
            <DialogTitle className="[overflow-wrap:anywhere]">{t("versions.title", { title: page.title })}</DialogTitle>
            <DialogDescription>{t("versions.text")}</DialogDescription>
            {read.error && (
              <p role="alert" className="text-[14px] text-danger">
                {t("versions.failed")}
              </p>
            )}
            {restore.error && (
              <p role="alert" className="text-[13px] text-danger">
                {t("versions.useFailed")}
              </p>
            )}
            <ul className="flex flex-col gap-1">
              {versions.map((v) => (
                <li key={v.version} className="flex min-h-14 flex-wrap items-center justify-between gap-x-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-[15px] font-medium">{format.dateTime(v.createdAt)}</p>
                    <p className="text-[13px] text-muted [overflow-wrap:anywhere]">
                      {v.approvedBy ? t("versions.approvedBy", { person: v.approvedBy }) : t("versions.approvedByGone")}
                    </p>
                  </div>
                  {v === latest ? (
                    <span className="text-[13px] text-muted">{t("versions.inUse")}</span>
                  ) : (
                    <Button
                      variant="ghost"
                      aria-label={t("versions.useOf", { date: format.dateTime(v.createdAt) })}
                      onClick={() => setPicked({ version: v.version, latest: latest!.version })}
                    >
                      {t("versions.use")}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            <DialogClose asChild>
              <Button variant="outline" className="justify-self-end">
                {t("common:actions.close")}
              </Button>
            </DialogClose>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
