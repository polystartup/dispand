import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Input } from "@/components/ui/input";
import { ManagersOnlyBadge } from "../components/data/ManagersOnly.tsx";
import { Empty, List } from "../components/settings/parts.tsx";
import { DataTabs } from "../components/settings/ResourceTabs.tsx";
import { PageHeader } from "../components/Placeholder.tsx";
import { ImportTableButton } from "../components/data/ImportDialog.tsx";
import { orpc } from "../lib/api.ts";
import { isReader } from "../lib/roles.ts";
import { useWorkspaces } from "../lib/workspace.tsx";
import { qualifiedName } from "@dispand/domain/plugins/names";

export const Route = createFileRoute("/_app/settings/data/")({ component: Tables });

function Tables() {
  const { t } = useTranslation("data");
  const tables = useQuery(orpc.tables.list.queryOptions());
  const navigate = useNavigate();
  const reader = isReader(useWorkspaces().current?.role);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const create = useMutation(
    orpc.tables.create.mutationOptions({
      onSuccess: async (table) => {
        await navigate({ to: "/settings/data/$tableId", params: { tableId: table.id } });
      },
    }),
  );

  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    create.mutate({ name: name.trim() });
  };

  const form = naming ? (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
      <Input
        aria-label={t("tables.name")}
        placeholder={t("tables.name")}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && setNaming(false)}
        maxLength={100}
        // eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the editor the person asked for
        autoFocus
        className="w-56"
      />
      <SaveButton mutation={create} disabled={name.trim() === ""}>
        {t("tables.create")}
      </SaveButton>
    </form>
  ) : (
    <Button onClick={() => setNaming(true)}>
      <Plus /> {t("tables.new")}
    </Button>
  );
  const newTable = reader ? null : (
    <div className="flex flex-wrap items-center gap-2">
      {form}
      <ImportTableButton />
    </div>
  );

  return (
    <>
      {/* A reader has no Memory tab: it is read through procedures a reader is refused. */}
      {!reader && <DataTabs />}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={t("tables.title")} subtitle={reader ? undefined : t("tables.subtitle")} />
        {tables.data && tables.data.length > 0 && newTable}
      </div>
      {reader && <p className="mb-4 text-[14px] text-muted">{t("tables.readOnlyBanner")}</p>}
      {tables.error && (
        <p role="alert" className="text-[14px] text-danger">
          {t("tables.failed")}
        </p>
      )}
      {tables.data?.length === 0 && (
        <Empty title={t(reader ? "tables.emptyReaderTitle" : "tables.emptyTitle")} text={t(reader ? "tables.emptyReaderText" : "tables.emptyText")}>
          {newTable}
        </Empty>
      )}
      {tables.data && tables.data.length > 0 && (
        <List>
          {tables.data.map((table) => (
            <li key={table.id}>
              <Link
                to="/settings/data/$tableId"
                params={{ tableId: table.id }}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-5 py-4 transition hover:bg-hover"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-[15px] font-medium">{qualifiedName(table.plugin?.name ?? null, table.name)}</span>
                  {table.managersOnly && <ManagersOnlyBadge />}
                </span>
                <span className="shrink-0 text-[13px] text-muted">{t("tables.rows", { count: table.rowCount })}</span>
              </Link>
            </li>
          ))}
        </List>
      )}
    </>
  );
}
