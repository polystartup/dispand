import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { selectClass } from "../data/NewFieldPopover.tsx";
import { FormField } from "../settings/parts.tsx";

const WORKSPACE = "workspace";

/**
 * Moves an entry of the reader's private memory to one the workspace reads, saying who will read it before it goes.
 * `onMoved` gets the sentence that says where it went.
 */
export function MoveEntry({ id, onMoved }: { id: string; onMoved: (said: string) => void }) {
  const { t } = useTranslation("memory");
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState(WORKSPACE);
  const [error, setError] = useState<string | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const tables = useQuery({ ...orpc.tables.list.queryOptions(), enabled: open });
  const agents = useQuery({ ...orpc.agents.list.queryOptions(), enabled: open });
  const move = useMutation(orpc.memories.move.mutationOptions());
  const targets = [
    { value: WORKSPACE, to: { scope: "workspace" as const }, label: t("move.workspace"), done: t("move.done.workspace") },
    ...(tables.data ?? []).map((table) => ({
      value: `table:${table.id}`,
      to: { scope: "table" as const, tableId: table.id },
      label: t("move.data", { table: table.name }),
      done: t("move.done.data", { table: table.name }),
    })),
    // Not Stem's own: the workspace doesn't read it.
    ...(agents.data ?? [])
      .filter((agent) => !agent.builtIn)
      .map((agent) => ({
        value: `agent:${agent.id}`,
        to: { scope: "agent" as const, agentId: agent.id },
        label: t("move.agent", { agent: agent.name }),
        done: t("move.done.agent", { agent: agent.name }),
      })),
  ];
  // One that went since the lists were read falls back to the workspace's, which the picker then shows.
  const target = targets.find((x) => x.value === to) ?? targets[0]!;

  async function submit() {
    setError(null);
    try {
      await move.mutateAsync({ id, to: target.to });
      onMoved(target.done);
    } catch (e) {
      if ((e as { code?: string }).code === "NOT_FOUND") {
        setError(t("move.gone"));
        void tables.refetch();
        void agents.refetch();
      } else setError(refusal(e, t("move.failed"), ["BAD_REQUEST"]));
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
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
          <select id="memory-move" className={selectClass} value={target.value} onChange={(e) => setTo(e.target.value)}>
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
            <Button variant="ghost">{t("move.cancel")}</Button>
          </DialogClose>
          <Button disabled={move.isPending} onClick={() => void submit()}>
            {t("move.submit")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
