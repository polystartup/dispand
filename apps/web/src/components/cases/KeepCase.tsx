import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";

/**
 * On the page of an ended Job started by a poll, a webhook or a table change: keeps its input as a case of its agent
 * (`cases.keep`), with a line on what a right result looks like. Nothing for any other Job, nor for one whose input retention
 * removed (it says so). Whoever may edit the agent keeps it, the Job's own person or not.
 */
export function KeepCase({ runId, agentId }: { runId: string; agentId: string }) {
  const { t } = useTranslation("runs");
  const format = useFormat();
  const client = useQueryClient();
  const state = useQuery({ ...orpc.cases.forJob.queryOptions({ input: { runId } }), retry: false });
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const field = useId();
  const hint = useId();
  // Where focus goes once the Job is kept: the button it came from is gone.
  const kept = useRef<HTMLParagraphElement>(null);
  const keep = useMutation(
    orpc.cases.keep.mutationOptions({
      onSuccess: async () => {
        await Promise.all([client.invalidateQueries({ queryKey: orpc.cases.forJob.key() }), client.invalidateQueries({ queryKey: orpc.cases.list.key() })]);
        setOpen(false);
      },
    }),
  );
  const data = state.data;
  if (!data?.keepable) return null;
  if (data.caseId)
    return (
      <p ref={kept} tabIndex={-1} className="mt-3 text-[14px] text-muted outline-none">
        {t("keepCase.kept")}{" "}
        <Link to="/settings/agents/$id" params={{ id: agentId }} search={{ tab: "cases" }} className="text-accent hover:underline">
          {t("keepCase.seeCases")}
        </Link>
      </p>
    );
  if (data.removed || !data.contentUntil)
    return (
      <p role="status" className="mt-3 text-[14px] text-muted">
        {t("keepCase.removed")}
      </p>
    );
  return (
    <div className="mt-3 grid gap-1.5">
      <Dialog open={open} onOpenChange={(next) => !keep.isPending && setOpen(next)}>
        <div>
          <DialogTrigger asChild>
            <Button type="button" variant="outline" size="sm" disabled={data.full} aria-describedby={data.full ? hint : undefined}>
              {t("keepCase.button")}
            </Button>
          </DialogTrigger>
        </div>
        {data.full && (
          <p id={hint} className="text-[13px] text-muted">
            {t("keepCase.full")}
          </p>
        )}
        <DialogContent
          onCloseAutoFocus={(e) => {
            // Kept, the button is replaced by a line saying so.
            if (kept.current) {
              e.preventDefault();
              kept.current.focus();
            }
          }}
        >
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              keep.mutate({ runId, ...(note.trim() ? { note: note.trim() } : {}) });
            }}
          >
            <DialogTitle>{t("keepCase.title")}</DialogTitle>
            <div className="grid gap-1.5">
              <label htmlFor={field} className="text-[14px] font-medium">
                {t("keepCase.note")}
              </label>
              <Textarea id={field} value={note} maxLength={1000} aria-describedby={`${field}-hint`} onChange={(e) => setNote(e.target.value)} />
              <p id={`${field}-hint`} className="text-[13px] text-muted">
                {t("keepCase.noteHint")}
              </p>
            </div>
            <DialogDescription>{t("keepCase.hint", { date: format.date(data.contentUntil) })}</DialogDescription>
            {keep.error && (
              <p role="alert" className="text-[13px] text-danger">
                {keep.error.message}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" disabled={keep.isPending} onClick={() => setOpen(false)}>
                {t("keepCase.cancel")}
              </Button>
              <SaveButton pending={keep.isPending}>{t("keepCase.submit")}</SaveButton>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
