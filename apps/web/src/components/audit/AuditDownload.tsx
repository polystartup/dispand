import { ORPCError } from "@orpc/client";
import { Download, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { csvOf, fileName, type FileFormat, jsonLinesOf } from "./auditFile.ts";

type Filter = Parameters<typeof api.audit.download>[0];
type Note = "preparing" | "empty" | "failed" | "signedOut" | { rows: number };

/** Gives `text` to the browser as a file, through a `blob:` address revoked once clicked. */
function save(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * The Download menu: the rows `filter` keeps (`audit.download`, at most the newest 10,000) as a CSV or JSON Lines file made
 * here, with a status line for each step, and a message above the list, until dismissed, when more rows matched than the file holds.
 */
export function AuditDownload({ filter }: { filter: Filter }) {
  const { t } = useTranslation("audit");
  const { number } = useFormat();
  const workspace = useWorkspaces().current;
  const [note, setNote] = useState<Note>();
  const [open, setOpen] = useState(false);
  const [capped, setCapped] = useState(false);
  const busy = note === "preparing";

  async function run(format: FileFormat) {
    setNote("preparing");
    try {
      const { rows, more } = await api.audit.download(filter);
      setCapped(more);
      if (!rows.length) return setNote("empty");
      save(
        fileName(workspace?.name ?? "", new Date(), format, more),
        format === "csv" ? csvOf(rows) : jsonLinesOf(rows),
        format === "csv" ? "text/csv;charset=utf-8" : "application/x-ndjson;charset=utf-8",
      );
      setNote({ rows: rows.length });
    } catch (error) {
      setNote(error instanceof ORPCError && error.status === 401 ? "signedOut" : "failed");
    }
  }

  const status = note === undefined ? "" : typeof note === "object" ? t("download.done", { count: note.rows, n: number(note.rows) }) : t(`download.${note}`);
  return (
    <>
      <DropdownMenu open={open} onOpenChange={(next) => setOpen(next && !busy)}>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" aria-disabled={busy} aria-busy={busy}>
            <Download aria-hidden /> {t("download.button")}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onSelect={() => void run("csv")}>{t("download.csv")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void run("jsonl")}>{t("download.jsonl")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <p role="status" className="basis-full text-[13px] text-muted empty:hidden">
        {status}
      </p>
      <div className={capped ? "flex basis-full items-center justify-between gap-3 rounded-xl bg-stripe px-4 py-2 text-[13px]" : "hidden"}>
        <p role="status">{capped && t("download.capped")}</p>
        {capped && (
          <Button type="button" variant="ghost" size="icon" aria-label={t("download.dismiss")} onClick={() => setCapped(false)}>
            <X aria-hidden />
          </Button>
        )}
      </div>
    </>
  );
}
