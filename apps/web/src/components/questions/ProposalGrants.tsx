import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { visibleText } from "@dispand/domain/visible-text";

type Grants = {
  bundles?: string[];
  tables?: string[] | "all";
  /** How many of a copy's tables only managers open, never which. */
  managersOnlyTables?: number;
  missingTables?: string[];
  tools?: string[];
  consultMode?: string;
  /** A template's, how many; a copy's, the workspace agents by name. */
  consults?: number | string[];
  /** How many private agents a copy may consult, never which. */
  privateConsults?: number;
  escalateMode?: string;
  preferAgents?: boolean;
  selfLearning?: string[];
  unasked?: string[];
  unaskedWhen?: string[];
  instructions?: string;
};

/**
 * What an agent proposed from a template, or as a copy, would be given, and what unlinking one detaches, as the server read it when it was
 * proposed: what the approval binds.
 */
export function ProposalGrants({ item }: { item: { tool: string; shown?: unknown } }) {
  const { t, i18n } = useTranslation(["questions", "plugins", "agents"]);
  const { list } = useFormat();
  if (item.tool === "agents_unlink") {
    const d = (item.shown as { detaches?: { triggers: string[]; decisions: number } } | undefined)?.detaches;
    if (!d) return null;
    const lines = [
      d.triggers.length ? t("questions:proposal.detaches.triggers", { list: list(d.triggers) }) : t("questions:proposal.detaches.noTriggers"),
      ...(d.decisions ? [t("questions:proposal.detaches.decisions", { count: d.decisions })] : []),
    ];
    return (
      <ul className="mt-1 list-disc pl-5 text-[13px] text-muted">
        {lines.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
    );
  }
  if (item.tool !== "agents_create_from_template" && item.tool !== "agents_duplicate") return null;
  const g = (item.shown as { grants?: Grants } | undefined)?.grants;
  if (!g) return null;
  const word = (key: string, fallback: string): string => (i18n.exists(key) ? t(key as never) : fallback);
  const lines = [
    ...(g.bundles
      ? [
          g.bundles.length
            ? t("plugins:picks.rights.bundles", { list: list(g.bundles.map((b) => word(`agents:rights.${b}.label`, b))) })
            : t("plugins:picks.rights.noBundles"),
        ]
      : []),
    ...(g.tables === "all"
      ? [t("plugins:picks.rights.allTables")]
      : g.tables
        ? [g.tables.length ? t("plugins:picks.rights.tables", { list: list(g.tables) }) : t("plugins:picks.rights.noTables")]
        : []),
    ...(g.managersOnlyTables ? [t("questions:proposal.granted.managersOnlyTables", { count: g.managersOnlyTables })] : []),
    ...(g.missingTables?.length ? [t("questions:proposal.granted.missingTables", { list: list(g.missingTables) })] : []),
    ...(g.tools?.length ? [t("plugins:picks.rights.tools", { list: list(g.tools) })] : []),
    ...(g.consultMode === "auto"
      ? [t("plugins:picks.rights.consultsAuto")]
      : g.consultMode === "whitelist" && Array.isArray(g.consults)
        ? [
            ...(g.consults.length ? [t("plugins:picks.rights.consults", { list: list(g.consults) })] : []),
            ...(g.privateConsults ? [t("questions:proposal.granted.privateConsults", { count: g.privateConsults })] : []),
          ]
        : g.consultMode === "whitelist" && g.consults
          ? [t("questions:proposal.granted.consults", { count: g.consults })]
          : []),
    ...(g.escalateMode === "auto"
      ? [t("plugins:picks.rights.escalationsAuto")]
      : g.escalateMode === "whitelist"
        ? [t("plugins:picks.rights.escalations")]
        : []),
    ...(g.preferAgents ? [t("plugins:picks.rights.preferAgents")] : []),
    ...(g.selfLearning?.length ? [t("plugins:picks.rights.learns", { list: list(g.selfLearning.map((x) => word(`agents:learns.${x}.label`, x))) })] : []),
    ...(g.unasked?.length ? [t("questions:proposal.granted.unasked", { list: list(g.unasked) })] : []),
    ...(g.unaskedWhen?.length ? [t("questions:proposal.granted.unaskedWhen", { list: list(g.unaskedWhen) })] : []),
  ];
  return (
    <>
      <ul className="mt-1 list-disc pl-5 text-[13px] text-muted">
        {lines.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
      {g.instructions && (
        <details className="mt-1 text-[13px]">
          <summary className="cursor-pointer text-muted">{t("questions:proposal.granted.instructions")}</summary>
          <p className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-stripe p-2">{visibleText(g.instructions)}</p>
        </details>
      )}
    </>
  );
}
