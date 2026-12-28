import { useTranslation } from "react-i18next";
import type { LimitRule } from "@dispand/domain/agents/limits";
import { useFormat } from "../../lib/format.ts";
import { useLimitWords } from "../../lib/limits.ts";
import { visibleText } from "@dispand/domain/visible-text";

type Grants = {
  bundles?: string[];
  tables?: string[] | "all";
  /** How many of a copy's tables only managers open, never which. */
  managersOnlyTables?: number;
  missingTables?: string[];
  tools?: string[];
  consultMode?: string;
  /** The workspace agents it may consult, by name. */
  consults?: string[];
  /** How many private agents a copy may consult, never which. */
  privateConsults?: number;
  escalateMode?: string;
  /** A copy's: the people its Jobs may ask, by name, and how many the reader isn't told of. */
  escalations?: string[];
  otherEscalations?: number;
  preferAgents?: boolean;
  selfLearning?: string[];
  unasked?: string[];
  /** What runs unasked when its arguments match: each action with the rules that say when, as the copy inherits them. */
  unaskedWhen?: { name: string; runWhen: LimitRule[]; neverWhen: LimitRule[] }[];
  instructions?: string;
};

/**
 * What an agent proposed from a template, or as a copy, would be given, and what unlinking one detaches, as the server read it when it was
 * proposed: what the approval binds.
 */
export function ProposalGrants({ item }: { item: { tool: string; shown?: unknown } }) {
  const { t, i18n } = useTranslation(["questions", "plugins", "agents"]);
  const { list, listOr } = useFormat();
  const limits = useLimitWords();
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
  // Each argument and value as a literal, as the rule compares it: quotes escaped, hidden characters shown, spaces kept (`whitespace-pre-wrap`),
  // a number unrounded. So one value never reads as two, nor a name as part of the rule.
  const literal = (v: string) => JSON.stringify(visibleText(v));
  const rule = (r: LimitRule) =>
    limits.rule({
      ...r,
      argument: literal(r.argument),
      value: Array.isArray(r.value) ? r.value.map(literal) : typeof r.value === "string" ? literal(r.value) : String(r.value),
    } as LimitRule);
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
      : g.consultMode === "whitelist"
        ? [
            ...(g.consults?.length ? [t("plugins:picks.rights.consults", { list: list(g.consults.map((name) => visibleText(name))) })] : []),
            ...(g.privateConsults ? [t("questions:proposal.granted.privateConsults", { count: g.privateConsults })] : []),
          ]
        : []),
    ...(g.escalateMode === "auto"
      ? [t("plugins:picks.rights.escalationsAuto")]
      : g.escalateMode === "whitelist" && g.escalations
        ? [
            g.escalations.length
              ? t("questions:proposal.granted.escalations", { list: list(g.escalations) })
              : g.otherEscalations
                ? null
                : t("questions:proposal.granted.noEscalations"),
            ...(g.otherEscalations ? [t("questions:proposal.granted.otherEscalations", { count: g.otherEscalations })] : []),
          ].filter((line): line is string => line !== null)
        : g.escalateMode === "whitelist"
          ? [t("plugins:picks.rights.escalations")]
          : []),
    ...(g.preferAgents ? [t("plugins:picks.rights.preferAgents")] : []),
    ...(g.selfLearning?.length ? [t("plugins:picks.rights.learns", { list: list(g.selfLearning.map((x) => word(`agents:learns.${x}.label`, x))) })] : []),
    ...(g.unasked?.length ? [t("questions:proposal.granted.unasked", { list: list(g.unasked) })] : []),
    ...(g.unaskedWhen ?? []).map((u) =>
      t(
        !u.runWhen.length
          ? "questions:proposal.granted.unaskedUnless"
          : u.neverWhen.length
            ? "questions:proposal.granted.unaskedWhenUnless"
            : "questions:proposal.granted.unaskedWhen",
        {
          action: u.name,
          rules: list(u.runWhen.map(rule)),
          never: listOr(u.neverWhen.map(rule)),
        },
      ),
    ),
  ];
  return (
    <>
      <ul className="mt-1 list-disc whitespace-pre-wrap pl-5 text-[13px] text-muted">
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
