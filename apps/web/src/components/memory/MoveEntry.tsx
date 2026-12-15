import { qualifiedName } from "@dispand/domain/plugins/names";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { invalidatePaths } from "../../lib/query-client.ts";
import { selectClass } from "../data/NewFieldPopover.tsx";
import { FormField } from "../settings/parts.tsx";

const WORKSPACE = "workspace";

/**
 * Moves an entry of the reader's private memory to one the workspace reads, saying who will read it before it goes.
 * `revision` is the one they see; `onMoved` gets the sentence that says where it went, or that its answer was lost.
 */
export function MoveEntry({ id, revision, onMoved }: { id: string; revision: number; onMoved: (said: string) => void }) {
  const { t } = useTranslation("memory");
  const [open, setOpen] = useState(false);
  // The one read before this opened: one that lands behind the dialog isn't moved unread.
  const [read, setRead] = useState(revision);
  const [to, setTo] = useState(WORKSPACE);
  const [error, setError] = useState<string | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const client = useQueryClient();
  const tables = useQuery({ ...orpc.tables.list.queryOptions(), enabled: open });
  const agents = useQuery({ ...orpc.agents.list.queryOptions(), enabled: open });
  // Sent now or failed: offline, it would wait and go by itself later.
  const move = useMutation({ ...orpc.memories.move.mutationOptions(), networkMode: "always" });
  const targets = [
    { value: WORKSPACE, to: { scope: "workspace" as const }, label: t("move.workspace"), done: t("move.done.workspace") },
    ...(tables.data ?? []).map((table) => {
      const name = qualifiedName(table.plugin?.name ?? null, table.name);
      return {
        value: `table:${table.id}`,
        to: { scope: "table" as const, tableId: table.id },
        label: t("move.data", { table: name }),
        done: t("move.done.data", { table: name }),
      };
    }),
    // Not Stem's own: the workspace doesn't read it.
    ...(agents.data ?? [])
      .filter((agent) => !agent.builtIn)
      .map((agent) => {
        const name = qualifiedName(agent.plugin?.name ?? null, agent.name);
        return {
          value: `agent:${agent.id}`,
          to: { scope: "agent" as const, agentId: agent.id },
          label: t("move.agent", { agent: name }),
          done: t("move.done.agent", { agent: name }),
        };
      }),
  ];
  // None once the chosen one is gone: they choose again, nothing is chosen for them.
  const target = targets.find((x) => x.value === to);

  async function submit() {
    if (!target) return;
    setError(null);
    try {
      await move.mutateAsync({ id, revision: read, to: target.to });
      onMoved(target.done);
    } catch (e) {
      const { code, message } = e as { code?: string; message: string };
      if (code === "NOT_FOUND") {
        setError(t("move.gone"));
        void tables.refetch();
        void agents.refetch();
      } else if (code === "BAD_REQUEST") setError(message);
      // It may have gone through: said on the page, next to the list that shows where the entry is.
      else onMoved(t("move.unknown"));
    }
    void invalidatePaths(client, ["memories"]);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        // Closing wouldn't stop a move on its way.
        if (move.isPending) return;
        if (o) setRead(revision);
        setOpen(o);
        setError(null);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">{t("move.action")}</Button>
      </DialogTrigger>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          title.current?.focus();
        }}
      >
        <DialogTitle ref={title} tabIndex={-1} className="outline-none">
          {t("move.title")}
        </DialogTitle>
        <FormField label={t("move.where")} htmlFor="memory-move">
          <select id="memory-move" className={selectClass} value={target?.value ?? ""} disabled={move.isPending} onChange={(e) => setTo(e.target.value)}>
            {!target && (
              <option value="" disabled>
                {t("move.choose")}
              </option>
            )}
            {targets.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </FormField>
        <DialogDescription>{t("move.confirm")}</DialogDescription>
        {error && (
          <p role="alert" className="text-[13px] text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="ghost" disabled={move.isPending}>
              {t("move.cancel")}
            </Button>
          </DialogClose>
          <Button disabled={move.isPending || !target} onClick={() => void submit()}>
            {t("move.submit")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
