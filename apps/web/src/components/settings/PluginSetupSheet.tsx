import { visibleText } from "@dispand/domain/visible-text";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Text as Said } from "@dispand/domain";
import type { TFunction } from "i18next";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useText } from "../../lib/message.ts";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { ProposalItems } from "../questions/ProposalItems.tsx";
import { type api, orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { Check, Section, toggled } from "./parts.tsx";
import { refreshPluginWork } from "./plugin-work.ts";
import { useDefinitionPicks } from "./PluginDefinitionPicks.tsx";

type Plugin = Awaited<ReturnType<typeof api.plugins.list>>[number];
type Outcome = Awaited<ReturnType<typeof api.plugins.setUp>>["outcomes"][number];

/** What an item is made from, in words: `primitive:Matters` is the table Matters. */
function madeFrom(t: TFunction<"plugins">, o: Outcome): string {
  if (o.from?.startsWith("primitive:")) return t("setup.table", { name: o.from.slice("primitive:".length) });
  if (o.from?.startsWith("field:")) return t("setup.field", { name: o.from.slice("field:".length) });
  if (o.from?.startsWith("agent:")) return t("setup.agent", { name: o.from.slice("agent:".length) });
  return o.tool === "tables_set_primitive" ? t("setup.primitive") : o.tool;
}

/**
 * Sets a workspace up from a plugin's definitions: the owner ticks its tables and agents (each on a
 * harness), reads the items that will be made (as an Approval shows a proposal's), and makes them.
 * A run that stops keeps what it made; setting up again resumes. Mount it only while open. From a
 * conversation's setup card (`runId`), an agent it makes wakes that conversation.
 */
export function PluginSetupSheet({ plugin, runId, onClose }: { plugin: Plugin; runId?: string; onClose: () => void }) {
  const { t } = useTranslation("plugins");
  const text = useText();
  const queryClient = useQueryClient();
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const definitions = useDefinitionPicks(plugin.definitions, harnesses.data);
  // The plugin's servers that aren't tools yet and can be added as they are: over HTTP, with no
  // setting to enter, or a standard plugin's stdio server, on the runner the owner picks. Ticked
  // by the owner, once they see where its calls go or what it runs.
  const servers = (plugin.available?.mcpServers ?? []).filter((s) => (s.type === "http" && s.settings.length === 0) || (s.type === "stdio" && s.entry));
  const runners = useQuery({ ...orpc.runners.list.queryOptions(), enabled: servers.some((s) => s.type === "stdio") });
  const [pickedServers, setPickedServers] = useState(() => new Set<string>());
  const [runnerOf, setRunnerOf] = useState<Record<string, string>>({});
  const serverPicks = servers
    .filter((s) => pickedServers.has(s.name))
    .map((s) => ({ name: s.name, ...(s.type === "stdio" && runnerOf[s.name] ? { runnerId: runnerOf[s.name] } : {}) }));
  const pick = { ...definitions.pick, ...(serverPicks.length ? { servers: serverPicks } : {}) };
  const any = definitions.any || serverPicks.length > 0;
  const preview = useQuery({ ...orpc.plugins.setupPreview.queryOptions({ input: { id: plugin.id, pick } }), enabled: any, retry: false });
  const setUp = useMutation(orpc.plugins.setUp.mutationOptions({ onError: () => refreshPluginWork(queryClient) }));
  const [error, setError] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<Outcome[] | null>(null);
  // Each tool it adds goes to the agents whose template asks for it, as offered, unless the manager unticks one.
  const [declined, setDeclined] = useState(() => new Set<string>());
  const [notGiven, setNotGiven] = useState<{ agent: string; reason: Said }[]>([]);
  const offers = preview.data?.offers ?? [];
  const give = offers.flatMap((o) => o.agents.filter((a) => !declined.has(pair(o.tool, a.id))).map((a) => ({ tool: o.tool, agentId: a.id })));

  async function submit() {
    if (!preview.data) return;
    setError(null);
    try {
      const done = await setUp.mutateAsync({
        id: plugin.id,
        pick,
        reviewed: preview.data.reviewed,
        ...(give.length ? { give } : {}),
        ...(runId ? { runId } : {}),
      });
      // A tool a ticked agent didn't get, and why: by the names the sheet offered.
      const agentName = (id: string) => offers.flatMap((o) => o.agents).find((a) => a.id === id)?.name ?? id;
      setNotGiven((done.given ?? []).flatMap((g) => (g.refused ? [{ agent: agentName(g.agentId), reason: g.refused }] : [])));
      setOutcomes(done.outcomes);
    } catch (e) {
      setError(refusal(e, t("setup.failed")));
    }
  }

  const items = preview.data?.items ?? [];
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-lg">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">{t("setup.title", { name: visibleText(plugin.name) })}</SheetTitle>
          <SheetDescription>{t("setup.description")}</SheetDescription>
        </SheetHeader>
        <div className="space-y-6 px-6 pb-6">
          {outcomes ? (
            <SetupOutcomes outcomes={outcomes} notGiven={notGiven} onClose={onClose} />
          ) : (
            <>
              {definitions.sections}
              {servers.length > 0 && (
                <Section id="setup-servers" title={t("setup.tools")}>
                  <ul className="space-y-2">
                    {servers.map((s) => (
                      <li key={s.name} className="space-y-2">
                        <Check
                          checked={pickedServers.has(s.name)}
                          onChange={() => setPickedServers((prev) => toggled(prev, s.name))}
                          label={visibleText(s.name)}
                          detail={visibleText(
                            s.type === "stdio"
                              ? t("setup.stdioServer", { command: [s.entry!.command, ...(s.entry!.args ?? [])].join(" ") })
                              : t("setup.server", { url: s.url ?? "" }),
                          )}
                        />
                        {s.type === "stdio" && pickedServers.has(s.name) && (
                          <Select value={runnerOf[s.name] ?? ""} onValueChange={(v) => setRunnerOf((prev) => ({ ...prev, [s.name]: v }))}>
                            <SelectTrigger aria-label={t("setup.runnerFor", { name: visibleText(s.name) })} className="w-full">
                              <SelectValue placeholder={t("setup.pickRunner")} />
                            </SelectTrigger>
                            <SelectContent>
                              {runners.data?.map((r) => (
                                <SelectItem key={r.id} value={r.id}>
                                  {r.name}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                      </li>
                    ))}
                  </ul>
                </Section>
              )}
              {any && (
                <Section id="setup-items" title={t("setup.willMake")}>
                  {preview.error ? (
                    <p role="alert" className="text-[13px] text-danger">
                      {refusal(preview.error, t("setup.previewFailed"))}
                    </p>
                  ) : !preview.data ? (
                    <p className="text-[13px] text-muted">{t("setup.reading")}</p>
                  ) : items.length === 0 ? (
                    <p className="text-[13px] text-muted">{t("setup.nothing")}</p>
                  ) : (
                    <ProposalItems proposal={{ id: "", status: "draft", items, names: preview.data.names }} byPerson />
                  )}
                  {preview.data && preview.data.waiting.length > 0 && (
                    <ul aria-label={t("setup.notMade")} className="space-y-1 text-[13px]">
                      {preview.data.waiting.map((w, i) => (
                        <li key={i}>
                          <span className="font-medium">{visibleText(w.definition)}</span> <span className="text-muted">{text(w.reason)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Section>
              )}
              {offers.length > 0 && <ToolOffers offers={offers} declined={declined} onToggle={(key) => setDeclined((prev) => toggled(prev, key))} />}
              {error && (
                <p role="alert" className="text-[13px] text-danger">
                  {error}
                </p>
              )}
              <div className="flex items-center gap-2">
                <Button type="button" disabled={setUp.isPending || preview.isFetching || items.length === 0 || definitions.blank} onClick={() => void submit()}>
                  {setUp.isPending ? t("setup.settingUp") : t("setup.submit")}
                </Button>
                <Button type="button" variant="ghost" onClick={onClose}>
                  {t("setup.cancel")}
                </Button>
              </div>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** A tool and an agent it goes to, as one key. */
const pair = (tool: string, agentId: string) => `${tool}\n${agentId}`;

/** Each tool the setup adds, with the agents whose template asks for it: ticked, it goes to them. */
function ToolOffers({
  offers,
  declined,
  onToggle,
}: {
  offers: { tool: string; agents: { id: string; name: string }[] }[];
  declined: Set<string>;
  onToggle: (key: string) => void;
}) {
  const { t } = useTranslation("plugins");
  return (
    <Section id="setup-offers" title={t("setup.give")}>
      {offers.map((o) => (
        <fieldset key={o.tool} className="space-y-2">
          <legend className="text-[13px] text-muted">{t("setup.giveTool", { tool: visibleText(o.tool) })}</legend>
          {o.agents.map((a) => (
            <Check
              key={a.id}
              checked={!declined.has(pair(o.tool, a.id))}
              onChange={() => onToggle(pair(o.tool, a.id))}
              label={visibleText(a.name)}
              detail={t("setup.giveDetail")}
            />
          ))}
        </fieldset>
      ))}
    </Section>
  );
}

/** What a setup made, refused or left, and the tools a ticked agent didn't get. */
function SetupOutcomes({ outcomes, notGiven, onClose }: { outcomes: Outcome[]; notGiven: { agent: string; reason: Said }[]; onClose: () => void }) {
  const { t } = useTranslation("plugins");
  const text = useText();
  return (
    <Section id="setup-outcomes" title={t("setup.made")}>
      {outcomes.length === 0 ? (
        <p className="text-[13px] text-muted">{t("setup.allDone")}</p>
      ) : (
        <ol className="space-y-1 text-[13px]">
          {outcomes.map((o) => (
            <li key={o.$item}>
              <Trans
                t={t}
                i18nKey="setup.line"
                values={{ item: visibleText(madeFrom(t, o)), outcome: t(`setup.outcome.${o.outcome}`) }}
                components={[<span className={o.outcome === "refused" ? "text-danger" : o.outcome === "made" ? "" : "text-faint"} />]}
              />
              {o.error && <span className="block text-danger">{text(o.error)}</span>}
            </li>
          ))}
        </ol>
      )}
      {outcomes.some((o) => o.outcome === "refused") && <p className="text-[13px] text-muted">{t("setup.stopped")}</p>}
      {notGiven.length > 0 && (
        <ul aria-label={t("setup.notGiven")} className="space-y-1 text-[13px]">
          {notGiven.map((g, i) => (
            <li key={i}>
              <span className="font-medium">{visibleText(g.agent)}</span> <span className="text-danger">{text(g.reason)}</span>
            </li>
          ))}
        </ul>
      )}
      <Button type="button" variant="ghost" onClick={onClose}>
        {t("setup.close")}
      </Button>
    </Section>
  );
}
