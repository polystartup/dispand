import { visibleDeep, visibleText } from "@dispand/domain/visible-text";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { api } from "../../lib/api.ts";
import { Check, Section, toggled } from "./parts.tsx";

type Definition = Awaited<ReturnType<typeof api.plugins.preview>>["definitions"]["agents"][number];
/** An agent definition as the install's preview reads it (with its rights), or as the plugin's list shows it (with whether it is made). */
type AgentDefinition = Pick<Definition, "name" | "description"> &
  Partial<Pick<Definition, "bundles" | "tables" | "tools" | "consults" | "consultMode" | "escalateMode" | "preferAgents" | "selfLearning">> & {
    harness?: Definition["harness"] | null;
    setUp?: boolean;
  };
type Harness = Awaited<ReturnType<typeof api.harnesses.list>>[number];
/** A plugin's definitions, each with whether it is made already (none is, before the install). */
type Offered = { primitives: { name: string; setUp?: boolean }[]; agents: AgentDefinition[]; triggers: { name: string; agent: string; setUp?: boolean }[] };

/** What an agent definition's Jobs may do, in words: shown before it is made when no proposal shows it. */
export function AgentRights({ d: askedD }: { d: AgentDefinition }) {
  // Shown with its hidden characters written out (`visibleText`).
  const d = visibleDeep(askedD);
  const { t, i18n } = useTranslation(["plugins", "agents"]);
  const { list } = useFormat();
  const { bundles = [], tools = [], consults = [], selfLearning = [] } = d;
  // As the server reads a definition: its own mode, else whitelist when it lists agents.
  const consultMode = d.consultMode ?? (consults.length ? "whitelist" : "disabled");
  const lines = [
    bundles.length
      ? t("picks.rights.bundles", { list: list(bundles.map((b) => (i18n.exists(`agents:rights.${b}.label`) ? t(`agents:rights.${b}.label`) : b))) })
      : t("picks.rights.noBundles"),
    d.tables === undefined || d.tables === "all"
      ? t("picks.rights.allTables")
      : d.tables.length
        ? t("picks.rights.tables", { list: list(d.tables) })
        : t("picks.rights.noTables"),
    ...(tools.length ? [t("picks.rights.tools", { list: list(tools) })] : []),
    ...(consultMode === "auto"
      ? [t("picks.rights.consultsAuto")]
      : consultMode === "whitelist" && consults.length
        ? [t("picks.rights.consults", { list: list(consults.map((c) => c.agent)) })]
        : []),
    // A plugin names no people: its whitelist starts empty, for a person to fill.
    ...(d.escalateMode === "auto" ? [t("picks.rights.escalationsAuto")] : d.escalateMode === "whitelist" ? [t("picks.rights.escalations")] : []),
    ...(d.preferAgents ? [t("picks.rights.preferAgents")] : []),
    ...(selfLearning.length
      ? [t("picks.rights.learns", { list: list(selfLearning.map((x) => (i18n.exists(`agents:learns.${x}.label`) ? t(`agents:learns.${x}.label`) : x))) })]
      : []),
  ];
  return (
    <ul aria-label={t("picks.rights.label", { name: d.name })} className="ml-7 space-y-0.5 text-[12px] text-muted">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
      {selfLearning.includes("workspace") && <li>{t("agents:learns.workspace.text")}</li>}
    </ul>
  );
}

/**
 * The tables, agents and triggers to set up from a plugin, as `setUp` takes them: every table and
 * every agent not made yet ticked, each agent on a harness, each trigger with its agent. `rights`
 * shows what each ticked agent may do, for a sheet that has no proposal to show it.
 */
/** A setup as a proposal names it: the tables, the agents on their harnesses and the triggers it picked. */
export type DefinitionPick = { primitives?: string[]; agents?: { name: string; harnessId: string; as?: string }[]; triggers?: string[] };
/**
 * One agent to make from a template: its own name, and the harness picked for it (none: the template's kind). `fallback`: its name is
 * the template's own, sent as no name, so a setup cut short resumes with the agent it made whatever its owner renamed it.
 */
type Row = { as: string; harnessId?: string; fallback?: boolean };

/** `initial`: what starts ticked instead (a proposal's setup); a name matches whatever its case, as on the server. */
export function useDefinitionPicks(definitions: Offered, harnesses: Harness[] | undefined, rights = false, initial?: DefinitionPick) {
  const { t } = useTranslation("plugins");
  const { list } = useFormat();
  const { primitives, agents, triggers } = definitions;
  // All ticked: a table made by a run that stopped may still lack its fields, and a run only adds what is missing.
  const named = (names: string[] | undefined, name: string) => !initial || (names ?? []).some((n) => n.toLowerCase() === name.toLowerCase());
  const [picked, setPicked] = useState(() => new Set(primitives.map((d) => d.name).filter((n) => named(initial?.primitives, n))));
  const [pickedAgents, setPickedAgents] = useState(
    () =>
      new Set(
        agents
          .filter(
            (d) =>
              !d.setUp &&
              named(
                initial?.agents?.map((a) => a.name),
                d.name,
              ),
          )
          .map((d) => d.name),
      ),
  );
  // Each template's agents to make, each with its own name: two of one template need two names.
  // Shown after its plugin's name, as every plugin's agent is. Within the 100 characters a name has, its number kept.
  const nameOf = (d: AgentDefinition, n = 1) => (n > 1 ? `${d.name.slice(0, 100 - ` ${n}`.length)} ${n}` : d.name);
  const [rows, setRows] = useState<Record<string, Row[]>>(() =>
    Object.fromEntries(
      agents.map((d) => {
        const asked = initial?.agents?.filter((a) => a.name.toLowerCase() === d.name.toLowerCase()) ?? [];
        return [
          d.name,
          asked.length ? asked.map((a) => ({ as: a.as ?? d.name, harnessId: a.harnessId, fallback: a.as === undefined })) : [{ as: nameOf(d), fallback: true }],
        ];
      }),
    ),
  );
  const setRow = (d: AgentDefinition, i: number, row: Partial<Row>) =>
    setRows((prev) => ({ ...prev, [d.name]: prev[d.name]!.map((r, j) => (j === i ? { ...r, ...row } : r)) }));
  // The harness picked for an agent, else the first of the kind its definition is written for.
  const harnessOf = (d: AgentDefinition, row: Row) => row.harnessId ?? (harnesses?.find((h) => h.type === d.harness) ?? harnesses?.[0])?.id;
  const agentPicks = agents.flatMap((d) =>
    pickedAgents.has(d.name)
      ? (rows[d.name] ?? []).flatMap((row) => {
          const harnessId = harnessOf(d, row);
          if (!harnessId || !row.as.trim()) return [];
          return [{ name: d.name, harnessId, ...(row.fallback && row.as === d.name ? {} : { as: row.as.trim() }) }];
        })
      : [],
  );
  // A ticked agent with no name is never left out unsaid: the sheet waits until it is named or removed.
  const blank = agents.some((d) => pickedAgents.has(d.name) && (rows[d.name] ?? []).some((row) => !row.as.trim()));
  // A trigger goes with its agent: ticked while its agent is ticked or made, unless the owner unticks it.
  const [unticked, setUnticked] = useState(() => new Set<string>(triggers.filter((tr) => !named(initial?.triggers, tr.name)).map((tr) => tr.name)));
  // Names match as the server matches them: whatever their case.
  const offered = triggers.filter(
    (tr) => !tr.setUp && agents.some((d) => d.name.toLowerCase() === tr.agent.toLowerCase() && (d.setUp || pickedAgents.has(d.name))),
  );
  const triggerPicks = offered.filter((tr) => !unticked.has(tr.name)).map((tr) => tr.name);
  const pick = {
    primitives: primitives.map((d) => d.name).filter((n) => picked.has(n)),
    ...(agentPicks.length ? { agents: agentPicks } : {}),
    ...(triggerPicks.length ? { triggers: triggerPicks } : {}),
  };
  const any = pick.primitives.length > 0 || agentPicks.length > 0 || triggerPicks.length > 0;

  const sections = (
    <>
      {primitives.length > 0 && (
        <Section id="setup-tables" title={t("picks.tables")}>
          <ul className="space-y-1">
            {primitives.map((d) => (
              <li key={d.name}>
                <Check
                  checked={picked.has(d.name)}
                  onChange={() => setPicked((prev) => toggled(prev, d.name))}
                  label={visibleText(d.name)}
                  detail={d.setUp ? t("picks.tableMade") : t("picks.notSetUp")}
                />
              </li>
            ))}
          </ul>
        </Section>
      )}
      {agents.length > 0 && (
        <Section id="setup-agents" title={t("picks.agents")}>
          <p className="text-[13px] text-muted">{t("picks.agentsIntro")}</p>
          <ul className="space-y-2">
            {agents.map((d) => (
              <li key={d.name} className="space-y-1">
                <Check
                  checked={pickedAgents.has(d.name)}
                  onChange={() => setPickedAgents((prev) => toggled(prev, d.name))}
                  label={visibleText(d.name)}
                  detail={[
                    d.setUp ? t("picks.agentMade") : d.description ? visibleText(d.description) : t("picks.notSetUp"),
                    !rights && d.selfLearning?.length ? t("picks.learnsInto", { list: visibleText(list(d.selfLearning)) }) : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                />
                {pickedAgents.has(d.name) && (
                  <AgentRows
                    d={d}
                    rows={rows[d.name] ?? []}
                    harnesses={harnesses}
                    harnessOf={(row) => harnessOf(d, row)}
                    onChange={(i, row) => setRow(d, i, row)}
                    onAdd={() => setRows((prev) => ({ ...prev, [d.name]: [...(prev[d.name] ?? []), { as: nameOf(d, (prev[d.name]?.length ?? 0) + 1) }] }))}
                    onRemove={(i) => setRows((prev) => ({ ...prev, [d.name]: prev[d.name]!.filter((_, j) => j !== i) }))}
                  />
                )}
                {rights && pickedAgents.has(d.name) && <AgentRights d={d} />}
              </li>
            ))}
          </ul>
          {harnesses?.length === 0 && <p className="text-[13px] text-faint">{t("picks.harnessFirst")}</p>}
        </Section>
      )}
      {offered.length > 0 && (
        <Section id="setup-triggers" title={t("picks.triggers")}>
          <ul className="space-y-2">
            {offered.map((tr) => (
              <li key={tr.name}>
                <Check
                  checked={!unticked.has(tr.name)}
                  onChange={() => setUnticked((prev) => toggled(prev, tr.name))}
                  label={visibleText(tr.name)}
                  detail={t("picks.startsJobs", { agent: visibleText(tr.agent) })}
                />
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
  return { pick, any, sections, blank };
}

/** The agents to make from one template: each its name and harness, a second one added on request. */
function AgentRows(props: {
  d: AgentDefinition;
  rows: Row[];
  harnesses: Harness[] | undefined;
  harnessOf: (row: Row) => string | undefined;
  onChange: (i: number, row: Partial<Row>) => void;
  onAdd: () => void;
  onRemove: (i: number) => void;
}) {
  const { d, rows, harnesses, harnessOf, onChange, onAdd, onRemove } = props;
  const { t } = useTranslation("plugins");
  return (
    <div className="ml-7 space-y-2">
      {rows.map((row, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <Input
            aria-label={t("picks.agentName", { template: visibleText(d.name), n: i + 1 })}
            value={row.as}
            onChange={(e) => onChange(i, { as: e.target.value })}
            maxLength={100}
            aria-invalid={!row.as.trim() || undefined}
            className="min-w-0 flex-1"
          />
          {!row.as.trim() && <p className="w-full text-[13px] text-danger">{t("picks.nameFirst")}</p>}
          {harnesses && harnesses.length > 0 && (
            <Select value={harnessOf(row) ?? ""} onValueChange={(id) => onChange(i, { harnessId: id })}>
              <SelectTrigger aria-label={t("picks.harnessOf", { name: visibleText(row.as || d.name) })} className="w-full sm:w-56">
                <SelectValue placeholder={t("picks.pickHarness")} />
              </SelectTrigger>
              <SelectContent>
                {harnesses.map((h) => (
                  <SelectItem key={h.id} value={h.id}>
                    {h.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {i > 0 && (
            <Button type="button" variant="ghost" onClick={() => onRemove(i)}>
              {t("picks.removeAgent", { name: visibleText(row.as || d.name) })}
            </Button>
          )}
        </div>
      ))}
      <Button type="button" variant="ghost" onClick={onAdd}>
        {t("picks.addAnother")}
      </Button>
    </div>
  );
}
