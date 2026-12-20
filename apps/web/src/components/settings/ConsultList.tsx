import { X } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useTranslation } from "react-i18next";
import { qualifiedName } from "@dispand/domain/plugins/names";

export type ConsultEntry = { agentId: string };
export type ConsultMode = "disabled" | "auto" | "whitelist";
type OtherAgent = { id: string; name: string; plugin?: { name: string } | null; bundles: string[] };

const MODES: ConsultMode[] = ["disabled", "auto", "whitelist"];

/** Who an agent may ask (`consults`) or escalate to (`escalations`): none, anyone, or the ones picked. */
export function ModeChoice({
  labelledBy,
  name,
  keys,
  mode,
  onModeChange,
}: {
  labelledBy: string;
  name: string;
  keys: "consults" | "escalations";
  mode: ConsultMode;
  onModeChange: (mode: ConsultMode) => void;
}) {
  const { t } = useTranslation("agents");
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="grid grid-cols-3 gap-1 rounded-xl bg-active p-1">
      {MODES.map((m) => (
        <label
          key={m}
          className={`flex cursor-pointer flex-col rounded-lg px-2 py-1.5 text-[13px] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-3 has-[:focus-visible]:outline-accent ${mode === m ? "bg-surface font-medium shadow-card" : "text-muted"}`}
        >
          <input type="radio" name={name} value={m} checked={mode === m} onChange={() => onModeChange(m)} className="sr-only" />
          <span>{t(`${keys}.modes.${m}.label`)}</span>
          <span className="text-[12px] font-normal text-faint">{t(`${keys}.modes.${m}.text`)}</span>
        </label>
      ))}
    </div>
  );
}
/** What auto offers at most, as the server caps it. */
const AUTO_CAP = 50;

const configures = (bundles: string[]) => bundles.includes("configure");

/**
 * Which agents this one may consult: none, every agent it may (auto), or those picked
 * (whitelist). The picks are kept in every mode. An agent that doesn't change the workspace can't
 * consult one that does: none can be added, and an entry a bundle change made so is shown inactive.
 */
export function ConsultList({
  agentId,
  bundles,
  mode,
  entries,
  agents,
  onModeChange,
  onChange,
}: {
  /** This agent, absent while it is being created. */
  agentId?: string;
  /** This agent's bundles as the form holds them. */
  bundles: string[];
  mode: ConsultMode;
  entries: ConsultEntry[];
  agents: OtherAgent[];
  onModeChange: (mode: ConsultMode) => void;
  onChange: (entries: ConsultEntry[]) => void;
}) {
  const { t } = useTranslation("agents");
  const mayAsk = (a: OtherAgent) => configures(bundles) || !configures(a.bundles);
  const others = agents.filter((a) => a.id !== agentId && mayAsk(a));
  const addable = others.filter((a) => !entries.some((e) => e.agentId === a.id));
  const editable = mode === "whitelist";
  return (
    <section aria-labelledby="agent-consults" className="space-y-2">
      <h3 id="agent-consults" className="text-[13px] font-medium text-muted">
        {t("consults.title")}
      </h3>
      <p className="text-[12px] text-faint">{t("consults.line")}</p>
      <ModeChoice labelledBy="agent-consults" name="consult-mode" keys="consults" mode={mode} onModeChange={onModeChange} />
      {mode === "auto" ? (
        <div className="space-y-1 text-[13px]">
          <p>{t(configures(bundles) ? "consults.auto" : "consults.autoLimited")}</p>
          <p className="text-faint">{t("consults.autoCount", { count: Math.min(others.length, AUTO_CAP) })}</p>
          {others.length > AUTO_CAP && <p className="text-faint">{t("consults.autoCapped", { max: AUTO_CAP })}</p>}
        </div>
      ) : entries.length === 0 ? (
        <p className="text-[13px] text-faint">{t(mode === "disabled" ? "consults.disabled" : "consults.none")}</p>
      ) : (
        <>
          <ul className={`space-y-0.5 rounded-xl bg-stripe p-1 ${editable ? "" : "opacity-60"}`}>
            {entries.map((e) => {
              const agent = agents.find((a) => a.id === e.agentId);
              const name = agent ? qualifiedName(agent.plugin?.name ?? null, agent.name) : e.agentId;
              const inactive = agent && !mayAsk(agent);
              return (
                <li key={e.agentId} className="space-y-1 px-3 py-2 text-[14px]">
                  <div className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate">{name}</span>
                    {editable && (
                      <button
                        type="button"
                        aria-label={t("consults.remove", { name })}
                        className="-my-2 -mr-2 grid size-11 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover"
                        onClick={() => onChange(entries.filter((x) => x.agentId !== e.agentId))}
                      >
                        <X className="size-3.5" />
                      </button>
                    )}
                  </div>
                  {inactive && <p className="text-[12px] text-danger">{t("consults.inactive")}</p>}
                </li>
              );
            })}
          </ul>
          {mode === "disabled" && <p className="text-[12px] text-faint">{t("consults.kept", { mode: t("consults.modes.whitelist.label") })}</p>}
        </>
      )}
      {editable && addable.length > 0 && (
        <Select value="" onValueChange={(id) => onChange([...entries, { agentId: id }])}>
          <SelectTrigger aria-label={t("consults.add")} className="w-full">
            <SelectValue placeholder={t("consults.add")} />
          </SelectTrigger>
          <SelectContent>
            {addable.map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {qualifiedName(a.plugin?.name ?? null, a.name)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </section>
  );
}
