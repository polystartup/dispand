import { ORPCError } from "@orpc/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { api, orpc } from "../../lib/api.ts";
import { downloadExport } from "../../lib/export-file.ts";
import { messageText } from "../../lib/message.ts";
import { refusal } from "../../lib/refusal.ts";
import { ConfirmationField, useConfirmation } from "./Confirmation.tsx";
import { PassphraseFields, passphraseProblem } from "./Passphrase.tsx";
import { List } from "./parts.tsx";

const PURPOSES = ["move", "backup"] as const;
type Space = { workspaceId: string; name: string };
/** Each control full width on a phone, stacked, the main one first. */
const control = "w-full sm:w-auto";
const actions = "flex flex-col gap-2 sm:flex-row-reverse sm:justify-start";

/** Taking the tab's workspace elsewhere, or a copy of it: its organization's owner's only. */
export function MoveWorkspace({ workspace }: { workspace: Space }) {
  const { t } = useTranslation("settings");
  const [open, setOpen] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  return (
    <section aria-labelledby="move-workspace" className="mt-8">
      <h2 id="move-workspace" className="mb-3 text-[17px] font-medium tracking-tight">
        {t("moveWorkspace.title")}
      </h2>
      <List>
        <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-4">
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              <Button variant="outline" className={control}>
                {t("moveWorkspace.download")}
              </Button>
            </DialogTrigger>
            <DialogContent
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                title.current?.focus();
              }}
            >
              <DialogTitle ref={title} tabIndex={-1} className="outline-none">
                {t("exportCopy.title", { workspace: workspace.name })}
              </DialogTitle>
              <DialogDescription asChild>
                <div className="space-y-2">
                  <p>{t("exportCopy.everything")}</p>
                  <p>{t("exportCopy.readers", { workspace: workspace.name })}</p>
                </div>
              </DialogDescription>
              <Checked workspace={workspace} />
            </DialogContent>
          </Dialog>
        </li>
      </List>
    </section>
  );
}

/** What the file would change or can't hold, first; then the choice, which it lets the owner make. */
function Checked({ workspace }: { workspace: Space }) {
  const { t, i18n } = useTranslation(["settings", "common"]);
  // Asked as the dialog opens, never kept: the workspace goes on changing.
  const input = { workspaceId: workspace.workspaceId };
  const plan = useQuery({
    queryKey: orpc.organization.exportPlan.key({ input }),
    queryFn: async ({ signal }) => {
      // One answer, once a check that may take minutes is over.
      for await (const checked of await api.organization.exportPlan(input, { signal })) return checked;
      throw new Error("The check ended without an answer");
    },
    ...{ gcTime: 0, staleTime: Infinity, retry: false },
  });
  if (plan.isError)
    return (
      <>
        <p role="alert" className="text-[14px] text-danger">
          {t("exportCopy.refused", { reason: refusal(plan.error, t("exportCopy.checkFailed")) })}
        </p>
        <div className={actions}>
          <Button className={control} disabled={plan.isFetching} onClick={() => void plan.refetch()}>
            {t("exportCopy.checkAgain")}
          </Button>
          <DialogClose asChild>
            <Button variant="outline" className={control}>
              {t("common:actions.cancel")}
            </Button>
          </DialogClose>
        </div>
      </>
    );
  if (!plan.data)
    return (
      <p role="status" className="text-[14px] text-muted">
        {t("exportCopy.checking")}
      </p>
    );
  const { changes, more } = plan.data;
  return (
    <>
      {changes.length > 0 && (
        <section aria-labelledby="export-changes" className="space-y-1 text-[13px]">
          <h3 id="export-changes" className="font-medium">
            {t("exportCopy.changes", { count: changes.length + more })}
          </h3>
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long list scrolls, by keyboard too */}
          <ul tabIndex={0} aria-labelledby="export-changes" className="max-h-40 list-disc overflow-y-auto pl-5 text-muted wrap-anywhere">
            {changes.map((change, i) => (
              <li key={i}>{messageText(i18n, change)}</li>
            ))}
            {more > 0 && <li>{t("exportCopy.more", { count: more })}</li>}
          </ul>
        </section>
      )}
      <ExportForm workspace={workspace} onCut={() => void plan.refetch()} />
    </>
  );
}

/** `onCut`: the file stopped before its end, which says no reason: the check does, if the workspace changed since. */
function ExportForm({ workspace, onCut }: { workspace: Space; onCut: () => void }) {
  const { t } = useTranslation(["settings", "common"]);
  const name = useId();
  const queryClient = useQueryClient();
  const [purpose, setPurpose] = useState<"move" | "backup">("backup");
  const [passphrase, setPassphrase] = useState({ first: "", again: "" });
  const [asked, setAsked] = useState(false);
  const confirmation = useConfirmation();
  const leaving = useRef(new AbortController());
  // Closed, the dialog leaves the download: the server ends the export.
  useEffect(() => {
    const left = new AbortController();
    leaving.current = left;
    return () => left.abort();
  }, []);
  const download = useMutation({
    mutationFn: async () => {
      await confirmation.confirm();
      await downloadExport({ workspaceId: workspace.workspaceId, purpose, passphrase: passphrase.first }, leaving.current.signal);
    },
    onError: (error) => {
      if (!(error instanceof ORPCError) && !leaving.current.signal.aborted) onCut();
    },
    onSettled: () => {
      void confirmation.refresh();
      // The banner of a workspace held to move.
      void queryClient.invalidateQueries({ queryKey: orpc.workspace.held.key() });
    },
  });
  const problem = passphraseProblem(passphrase);
  const busy = download.isPending;
  if (download.isSuccess)
    return (
      <>
        <p role="status" className="text-[14px]">
          {t(`exportCopy.done.${purpose}`, { workspace: workspace.name })}
        </p>
        <div className={actions}>
          <DialogClose asChild>
            <Button className={control}>{t("exportCopy.close")}</Button>
          </DialogClose>
        </div>
      </>
    );
  return (
    <form
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        setAsked(true);
        if (!problem && confirmation.ready && !busy) download.mutate();
      }}
    >
      <fieldset className="space-y-2" disabled={busy}>
        <legend className="mb-2 text-[13px] font-medium text-muted">{t("exportCopy.purpose")}</legend>
        {PURPOSES.map((value) => (
          <label key={value} className="flex items-start gap-2.5 text-[14px]">
            <input type="radio" name={name} value={value} checked={purpose === value} onChange={() => setPurpose(value)} className="mt-1 size-4 shrink-0" />
            <span className="min-w-0 wrap-anywhere">{t(`exportCopy.${value}`, { workspace: workspace.name })}</span>
          </label>
        ))}
      </fieldset>
      <PassphraseFields value={passphrase} onChange={setPassphrase} problem={asked ? problem : null} disabled={busy} />
      <ConfirmationField confirmation={confirmation} disabled={busy} />
      {download.isError && (
        <p role="alert" className="text-[13px] text-danger">
          {refusal(download.error, t("exportCopy.failed"), ["BAD_REQUEST", "CONFLICT", "FORBIDDEN", "NOT_FOUND", "TOO_MANY_REQUESTS"])}
        </p>
      )}
      <p role="status" className="text-[13px] text-muted empty:hidden">
        {busy && t("exportCopy.downloading")}
      </p>
      <div className={actions}>
        <Button type="submit" className={control} disabled={busy || !confirmation.ready}>
          {t("exportCopy.download")}
        </Button>
        <DialogClose asChild>
          <Button type="button" variant="outline" className={control}>
            {t("common:actions.cancel")}
          </Button>
        </DialogClose>
      </div>
    </form>
  );
}
