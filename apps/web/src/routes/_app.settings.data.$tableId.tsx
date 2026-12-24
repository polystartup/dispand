import { ORPCError } from "@orpc/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ChevronLeft, Ellipsis, Trash2, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Tabs as TabsPrimitive } from "radix-ui";
import type { RowQuery } from "@dispand/domain/data/query";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ManagersOnlyBadge, ManagersOnlySwitch } from "../components/data/ManagersOnly.tsx";
import { Grid } from "../components/data/Grid.tsx";
import { PrimitiveDialog } from "../components/data/PrimitiveDialog.tsx";
import { RowDetail } from "../components/data/RowDetail.tsx";
import { MemoryPanel } from "../components/memory/MemoryPanel.tsx";
import { StateTabs } from "../components/settings/Tabs.tsx";
import { TableTriggers, tableTriggers } from "../components/data/TableTriggers.tsx";
import { type DataSearch, parseDataSearch, toDataSearch } from "../lib/data-search.ts";
import { orpc } from "../lib/api.ts";
import { usePageTitle } from "../lib/page-title.ts";
import { refused } from "../lib/run-watch.ts";
import { isReader, managesWorkspace } from "../lib/roles.ts";
import { useWorkspaces } from "../lib/workspace.tsx";

const isNotFound = (error: unknown) => error instanceof ORPCError && error.code === "NOT_FOUND";

const TABS = ["rows", "triggers", "memory"] as const;

export const Route = createFileRoute("/_app/settings/data/$tableId")({
  // Kept as given; `parseDataSearch` drops what doesn't parse, so an old link still opens the table.
  validateSearch: (search: Record<string, unknown>): DataSearch => ({
    ...(search.q !== undefined && { q: typeof search.q === "string" ? search.q : JSON.stringify(search.q) }),
    ...((search.tab === "memory" || search.tab === "triggers") && { tab: search.tab }),
    ...(typeof search.memory === "string" && { memory: search.memory }),
    ...(typeof search.field === "string" && { field: search.field }),
    ...(typeof search.row === "string" && { row: search.row }),
  }),
  component: TablePage,
});

/** A reader's table heading: the name, as text, and its "Read-only" badge. */
function ReadOnlyTitle({ name }: { name: string }) {
  const { t } = useTranslation("data");
  return (
    <>
      <h1 className="min-h-11 min-w-0 truncate px-1 font-heading text-[1.75rem] font-semibold leading-tight tracking-[-0.035em] sm:text-[2.125rem]">{name}</h1>
      <span className="shrink-0 rounded-full bg-hover px-2.5 py-0.5 text-[13px] font-medium text-muted">{t("table.readOnly")}</span>
    </>
  );
}

/** The table's menu: its events and Delete. */
function TableMenu({ onEvents, onDelete }: { onEvents: () => void; onDelete: () => void }) {
  const { t } = useTranslation("data");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={t("table.menu")}>
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={onEvents}>
          <Zap /> {t("table.events")}
        </DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onSelect={onDelete}>
          <Trash2 /> {t("table.delete")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DeleteDialog({
  open,
  onOpenChange,
  name,
  remove,
  tableId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  remove: { error: { message: string } | null; isPending: boolean; mutate: (input: { id: string }) => void };
  tableId: string;
}) {
  const { t } = useTranslation("data");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogTitle>{t("table.confirm", { name: name })}</DialogTitle>
        <DialogDescription>{t("table.confirmText")}</DialogDescription>
        {remove.error && (
          <p role="alert" className="text-[13px] text-danger">
            {remove.error.message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("table.cancel")}
          </Button>
          <Button variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate({ id: tableId })}>
            {t("table.delete")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function TableGone() {
  const { t } = useTranslation("data");
  return (
    <div role="alert" className="text-[14px]">
      <p>{t("table.managersOnly.gone")}</p>
      <Link to="/settings/data" className="text-accent underline-offset-2 hover:underline">
        {t("table.managersOnly.goneLink")}
      </Link>
    </div>
  );
}

function TablePage() {
  const { t } = useTranslation("data");
  const { tableId } = Route.useParams();
  const search = Route.useSearch();
  const { user } = Route.useRouteContext();
  const { query, row } = useMemo(() => parseDataSearch(search), [search]);
  const queryClient = useQueryClient();
  const role = useWorkspaces().current?.role;
  const reader = isReader(role);
  const navigate = useNavigate({ from: Route.fullPath });
  const table = useQuery(orpc.tables.get.queryOptions({ input: { id: tableId } }));
  // A refused read keeps the last data: nothing of a table that can't be shown stays in the tab's title.
  usePageTitle(refused(table.error) ? undefined : table.data?.name);
  // A reader has no Triggers tab: its procedures refuse them.
  const triggers = useQuery({ ...tableTriggers(tableId), enabled: !reader });
  const [name, setName] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [settingEvents, setSettingEvents] = useState(false);
  // A rename made elsewhere reaches the field.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setName(table.data?.name ?? ""), [table.data?.name]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.tables.key() });
  /** A schema change: the fields, and the rows whose cells it changed. */
  const schemaChanged = async () => {
    await refresh();
    await queryClient.invalidateQueries({ queryKey: orpc.rows.list.key({ input: { tableId } }) });
  };
  const rename = useMutation(orpc.tables.rename.mutationOptions({ onSuccess: refresh, onError: () => setName(table.data?.name ?? "") }));
  const remove = useMutation(
    orpc.tables.delete.mutationOptions({
      onSuccess: async () => {
        await navigate({ to: "/settings/data" });
        await refresh();
      },
    }),
  );

  const saveName = () => {
    const next = name.trim();
    if (next === "" || next === table.data?.name) return setName(table.data?.name ?? "");
    rename.mutate({ id: tableId, name: next });
  };

  const setQuery = (next: RowQuery) => void navigate({ to: ".", search: (prev) => toDataSearch(next, prev), replace: true });
  const openRow = useCallback((id: string | undefined) => void navigate({ to: ".", search: (prev) => ({ ...prev, row: id }) }), [navigate]);

  // A table that went managers only under a member is, to them, one that isn't there.
  if (table.error && !table.data && isNotFound(table.error)) return <TableGone />;
  if (refused(table.error) || (table.error && !table.data))
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("table.failed")}
      </p>
    );
  if (!table.data) return <p className="text-[14px] text-muted">{t("table.loading")}</p>;

  const rowsView = (
    <>
      <Grid
        tableId={tableId}
        personId={user.id}
        name={table.data.name}
        fields={table.data.fields}
        selectedField={search.field}
        onSchemaChanged={schemaChanged}
        query={query}
        onQueryChange={setQuery}
        onOpenRow={openRow}
        requiredParent={table.data.parent?.required ? table.data.fields.find((f) => f.id === table.data.parent!.fieldId) : undefined}
        readOnly={reader}
      />
      {row && <RowDetail key={row} tableId={tableId} rowId={row} fields={table.data.fields} onClose={() => openRow(undefined)} readOnly={reader} />}
    </>
  );

  return (
    <div data-wide>
      <Link to="/settings/data" className="mb-1 inline-flex min-h-11 items-center gap-1 text-[13px] text-muted hover:text-fg">
        <ChevronLeft size={14} aria-hidden /> {t("table.back")}
      </Link>
      <div className="mb-6 flex items-center gap-2">
        {reader ? (
          <ReadOnlyTitle name={table.data.name} />
        ) : (
          <input
            aria-label={t("table.name")}
            value={name}
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
            onBlur={saveName}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") {
                setName(table.data?.name ?? "");
                e.currentTarget.blur();
              }
            }}
            className="min-h-11 min-w-0 flex-1 rounded-lg bg-transparent px-1 font-heading text-[1.75rem] font-semibold leading-tight tracking-[-0.035em] hover:bg-hover focus:bg-hover sm:text-[2.125rem]"
          />
        )}
        {table.data.managersOnly && <ManagersOnlyBadge />}
        {!reader && <TableMenu onEvents={() => setSettingEvents(true)} onDelete={() => setConfirmDelete(true)} />}
      </div>
      {managesWorkspace(role) && <ManagersOnlySwitch table={table.data} />}
      {rename.error && (
        <p role="alert" className="mb-4 text-[13px] text-danger">
          {rename.error.message}
        </p>
      )}
      {reader ? (
        rowsView
      ) : (
        <StateTabs
          label={t("table.tabs")}
          tabs={TABS.map(
            (tab) =>
              [tab, tab === "triggers" && triggers.data ? t("table.tab.triggersCount", { count: triggers.data.length }) : t(`table.tab.${tab}`)] as const,
          )}
          selected={search.tab ?? "rows"}
          onSelect={(next) => void navigate({ search: (prev) => ({ ...prev, tab: next === "rows" ? undefined : next, memory: undefined }) })}
        >
          <TabsPrimitive.Content value="rows">{rowsView}</TabsPrimitive.Content>
          <TabsPrimitive.Content value="triggers">
            <TableTriggers
              tableId={tableId}
              tableName={table.data.name}
              fields={table.data.fields}
              primitive={table.data.primitive}
              onEvents={() => setSettingEvents(true)}
            />
          </TabsPrimitive.Content>
          <TabsPrimitive.Content value="memory">
            <MemoryPanel
              key={tableId}
              where={{ scope: "table", tableId }}
              selectedId={search.memory}
              onDismissLink={() => navigate({ search: (prev) => ({ ...prev, memory: undefined }), replace: true })}
            />
          </TabsPrimitive.Content>
        </StateTabs>
      )}

      {!reader && settingEvents && <PrimitiveDialog table={table.data} open={settingEvents} onOpenChange={setSettingEvents} onSaved={schemaChanged} />}

      <DeleteDialog open={confirmDelete} onOpenChange={setConfirmDelete} name={table.data.name} remove={remove} tableId={tableId} />
    </div>
  );
}
