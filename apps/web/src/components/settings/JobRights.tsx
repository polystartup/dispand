import type { Bundle, TableScope } from "@dispand/domain/platform/bundles";
import { useTranslation } from "react-i18next";
import { managesWorkspace } from "../../lib/roles.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";

/** What an agent's Jobs may do through Dispand's own tools, and on which tables. */
export type Rights = { bundles: Bundle[]; dataTables: TableScope };

/** The bundles in the order the form shows them; each is named by `agents:rights.<bundle>.label` and `.text`. */
export const BUNDLES: Bundle[] = ["data", "configure"];

const box = "mt-1 size-4 accent-[var(--color-accent)]";

/** The agent's bundles and, once it has one, the tables they apply to: all of them or a chosen list. */
export function JobRights({
  rights,
  tables,
  manager,
  onChange,
}: {
  rights: Rights;
  tables: { id: string; name: string; managersOnly?: boolean }[];
  /** Whether the editor manages the workspace, their role in it when left out: only they are told of a table only managers open. */
  manager?: boolean;
  onChange: (rights: Rights) => void;
}) {
  const { t } = useTranslation("agents");
  const role = useWorkspaces().current?.role;
  const manages = manager ?? managesWorkspace(role);
  const { bundles, dataTables } = rights;
  const toggleBundle = (bundle: Bundle, on: boolean) => onChange({ ...rights, bundles: BUNDLES.filter((b) => (b === bundle ? on : bundles.includes(b))) });
  const listed = dataTables === "all" ? [] : dataTables;
  // A listed table that was deleted since stays visible to a manager, who can untick it. To anyone else it may be one only
  // managers open, so nothing is said of it: its id stays in `listed`, and so in what they save.
  const gone = manages ? listed.filter((id) => !tables.some((x) => x.id === id)) : [];
  const toggleTable = (id: string, on: boolean) => onChange({ ...rights, dataTables: on ? [...listed, id] : listed.filter((x) => x !== id) });
  return (
    <fieldset className="space-y-3">
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("rights.title")}</legend>
      {BUNDLES.map((bundle) => (
        <label key={bundle} className="flex items-start gap-3 text-[14px]">
          <input type="checkbox" className={box} checked={bundles.includes(bundle)} onChange={(e) => toggleBundle(bundle, e.target.checked)} />
          <span>
            {t(`rights.${bundle}.label`)}
            <span className="block text-[12px] text-faint">{t(`rights.${bundle}.text`)}</span>
          </span>
        </label>
      ))}
      {bundles.length > 0 && (
        <div className="ml-7 space-y-2 text-[14px]">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="job-tables"
              className="size-4 accent-[var(--color-accent)]"
              checked={dataTables === "all"}
              onChange={() => onChange({ ...rights, dataTables: "all" })}
            />
            {t("rights.allTables")}
          </label>
          {manages && <p className="ml-6 text-[12px] text-faint">{t("rights.allTablesHelp")}</p>}
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="job-tables"
              className="size-4 accent-[var(--color-accent)]"
              checked={dataTables !== "all"}
              onChange={() => onChange({ ...rights, dataTables: listed })}
            />
            {t("rights.someTables")}
          </label>
          {dataTables !== "all" && (
            <div className="ml-6 space-y-1.5">
              {tables.map((tb) => (
                <label key={tb.id} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    className="size-4 accent-[var(--color-accent)]"
                    checked={listed.includes(tb.id)}
                    onChange={(e) => toggleTable(tb.id, e.target.checked)}
                  />
                  {tb.name}
                  {tb.managersOnly && <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-muted">{t("rights.managersOnly")}</span>}
                </label>
              ))}
              {tables
                .filter((x) => x.managersOnly && listed.includes(x.id))
                .map((x) => (
                  <p key={x.id} className="text-[12px] text-muted">
                    {t("rights.managerLine", { table: x.name })}
                  </p>
                ))}
              {gone.map((id) => (
                <label key={id} className="flex items-center gap-2 text-muted">
                  <input type="checkbox" className="size-4 accent-[var(--color-accent)]" checked onChange={() => toggleTable(id, false)} />
                  {t("rights.deletedTable")}
                </label>
              ))}
              {tables.length === 0 && gone.length === 0 && <p className="text-[13px] text-muted">{t("rights.noTable")}</p>}
            </div>
          )}
        </div>
      )}
    </fieldset>
  );
}
