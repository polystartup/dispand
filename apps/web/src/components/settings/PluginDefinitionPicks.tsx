import { visibleDeep, visibleText } from "@dispand/domain/visible-text";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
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
export type DefinitionPick = { primitives?: string[]; agents?: { name: string; harnessId: string }[]; triggers?: string[] };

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
  const [chosen, setChosen] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      agents.flatMap((d) => initial?.agents?.filter((a) => a.name.toLowerCase() === d.name.toLowerCase()).map((a) => [d.name, a.harnessId]) ?? []),
    ),
  );
  // The harness picked for an agent, else the first of the kind its definition is written for.
  const harnessOf = (d: AgentDefinition) => chosen[d.name] ?? (harnesses?.find((h) => h.type === d.harness) ?? harnesses?.[0])?.id;
  const agentPicks = agents.flatMap((d) => {
    const harnessId = harnessOf(d);
    return pickedAgents.has(d.name) && harnessId ? [{ name: d.name, harnessId }] : [];
  });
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
                {pickedAgents.has(d.name) && !d.setUp && harnesses && harnesses.length > 0 && (
                  <Select value={harnessOf(d) ?? ""} onValueChange={(id) => setChosen((prev) => ({ ...prev, [d.name]: id }))}>
                    <SelectTrigger aria-label={t("picks.harnessOf", { name: visibleText(d.name) })} className="ml-7 w-[calc(100%-1.75rem)]">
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
                {rights && pickedAgents.has(d.name) && !d.setUp && <AgentRights d={d} />}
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
  return { pick, any, sections };
}
