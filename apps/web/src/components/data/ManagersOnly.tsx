import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { type api, orpc } from "../../lib/api.ts";

/** The badge that says, in words, a table is one only managers open. */
export function ManagersOnlyBadge() {
  const { t } = useTranslation("data");
  return <span className="shrink-0 rounded-full bg-hover px-2.5 py-0.5 text-[13px] font-medium text-muted">{t("table.managersOnly.badge")}</span>;
}

/** What names the table, one link per item, each named by the item. */
function Uses({ uses: u, onFollow }: { uses: Awaited<ReturnType<typeof api.tables.uses>>; onFollow: () => void }) {
  const { t } = useTranslation("data");
  const link = "text-accent underline-offset-2 hover:underline";
  const items = [
    ...u.agents.map((a) => ({
      key: `a${a.id}`,
      label: t("table.managersOnly.uses.agent", { name: a.name }),
      to: "/settings/agents/$id",
      params: { id: a.id },
    })),
    ...u.triggers.map((x) => ({
      key: `t${x.id}`,
      label: t("table.managersOnly.uses.trigger", { name: x.name }),
      to: "/settings/agents/$id",
      params: { id: x.agentId },
    })),
    ...u.workflows.flatMap((w) =>
      w.steps.map((s) => ({
        key: `w${w.id}${s.id}`,
        label: t("table.managersOnly.uses.step", { workflow: w.name, step: s.name }),
        to: "/settings/workflows/$id",
        params: { id: w.id },
      })),
    ),
    ...u.pages.map((p) => ({ key: `p${p.id}`, label: t("table.managersOnly.uses.page", { name: p.name }), to: "/p/$pageId", params: { pageId: p.id } })),
    ...u.fields.map((f) => ({
      key: `f${f.id}`,
      label: t("table.managersOnly.uses.field", { field: f.name, table: f.table }),
      to: "/settings/data/$tableId",
      params: { tableId: f.tableId },
    })),
  ];
  if (items.length === 0 && u.privateWorkflows === 0) return null;
  return (
    <>
      <p className="text-[14px]">{t("table.managersOnly.usesLead")}</p>
      {/* The list scrolls; the buttons after it don't. */}
      <ul aria-label={t("table.managersOnly.uses.list")} className="max-h-48 space-y-1 overflow-y-auto rounded-lg bg-hover p-3 text-[14px]">
        {items.map(({ key, label, to, params }) => (
          <li key={key}>
            <Link to={to} params={params as never} onClick={onFollow} className={link}>
              {label}
            </Link>
          </li>
        ))}
        {/* Other people's Private workflows: counted, nothing to open. */}
        {u.privateWorkflows > 0 && <li>{t("table.managersOnly.uses.privateWorkflows", { count: u.privateWorkflows })}</li>}
      </ul>
    </>
  );
}

/** The switch that makes a table one only managers open, its confirmation and the status line that says what it did. */
export function ManagersOnlySwitch({ table }: { table: { id: string; name: string; managersOnly: boolean } }) {
  const { t } = useTranslation("data");
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [status, setStatus] = useState<{ kind: "status" | "alert"; text: string } | null>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const control = useRef<HTMLInputElement>(null);
  const uses = useQuery({ ...orpc.tables.uses.queryOptions({ input: { id: table.id } }), enabled: confirming });
  const set = useMutation(
    orpc.tables.setManagersOnly.mutationOptions({
      onSuccess: async (saved) => {
        setConfirming(false);
        // Two managers at once: the screen follows what was stored.
        setStatus({ kind: "status", text: t(saved.managersOnly ? "table.managersOnly.on" : "table.managersOnly.off", { name: saved.name }) });
        await queryClient.invalidateQueries({ queryKey: orpc.tables.key() });
      },
      onError: (_e, vars) => {
        setConfirming(false);
        setStatus({ kind: "alert", text: t(vars.managersOnly ? "table.managersOnly.failedOn" : "table.managersOnly.failedOff", { name: table.name }) });
      },
    }),
  );
  const change = (next: boolean) => {
    if (set.isPending) return;
    setStatus(null);
    if (next) setConfirming(true);
    else set.mutate({ id: table.id, managersOnly: false });
  };
  return (
    <div className="mb-4">
      <label className="flex items-center gap-2 text-[14px] font-medium">
        <Switch
          ref={control}
          checked={table.managersOnly}
          // Not `disabled`, which would drop the focus while it saves.
          aria-disabled={set.isPending}
          aria-describedby={`managers-only-help-${table.id}`}
          onChange={(e) => change(e.target.checked)}
          className="size-4 accent-[var(--color-accent)]"
        />
        {t("table.managersOnly.label")}
      </label>
      <p id={`managers-only-help-${table.id}`} className="ml-6 text-[12px] text-faint">
        {t("table.managersOnly.help")}
      </p>
      <p role="status" className="ml-6 text-[13px] text-muted">
        {status?.kind === "status" ? status.text : ""}
      </p>
      {status?.kind === "alert" && (
        <p role="alert" className="ml-6 text-[13px] text-danger">
          {status.text}
        </p>
      )}
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            keep.current?.focus();
          }}
          // Back on the switch, whichever way the dialog closed.
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            control.current?.focus();
          }}
        >
          <DialogTitle>{t("table.managersOnly.confirmTitle", { name: table.name })}</DialogTitle>
          <DialogDescription>{t("table.managersOnly.confirmText")}</DialogDescription>
          {uses.isPending && (
            <p role="status" className="text-[14px] text-muted">
              {t("table.managersOnly.usesLoading")}
            </p>
          )}
          {uses.isError && (
            <p role="alert" className="text-[14px] text-danger">
              {t("table.managersOnly.usesFailed")}
            </p>
          )}
          {uses.isSuccess && <Uses uses={uses.data} onFollow={() => setConfirming(false)} />}
          <div className="flex justify-end gap-2">
            <Button ref={keep} variant="ghost" onClick={() => setConfirming(false)}>
              {t("table.managersOnly.keep")}
            </Button>
            <Button disabled={set.isPending || !uses.isSuccess} onClick={() => set.mutate({ id: table.id, managersOnly: true })}>
              {t("table.managersOnly.make")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
