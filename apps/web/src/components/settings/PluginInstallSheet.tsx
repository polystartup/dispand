import { visibleText } from "@dispand/domain/visible-text";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useText } from "../../lib/message.ts";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { api, orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { box, Check, FormField, Section, toggled } from "./parts.tsx";
import { type DefinitionPick, useDefinitionPicks } from "./PluginDefinitionPicks.tsx";
import { CommunityNote, RunsNatively } from "./PluginNative.tsx";
import { acceptedScan, asScan, asScanned, PluginScan, restartScanPolls, scanAllows, useLiveScan } from "./PluginScan.tsx";
import { useWorkspaces } from "../../lib/workspace.tsx";

type Preview = Awaited<ReturnType<typeof api.plugins.preview>>;

/** The install sheet of a plugin: what it brings (skills and agents ticked by default, MCP servers not), and what is never imported. Mount it only while open. */
type Picked = { skills: string[]; setup: DefinitionPick };

export function PluginInstallSheet({
  marketplaceId,
  entryName,
  description,
  picked,
  onClose,
}: {
  marketplaceId: string;
  entryName: string;
  /** The entry's description, quoted on the scan's card as the plugin's own words. */
  description?: string | null;
  /** What starts ticked, from a proposal a manager installs themselves: its skills and setup, nothing else. */
  picked?: Picked;
  onClose: () => void;
}) {
  const { t } = useTranslation("plugins");
  const queryClient = useQueryClient();
  // The earlier scanned version, once the manager picked it: read and installed at that commit.
  const [at, setAt] = useState<string | undefined>();
  const input = { marketplaceId, entryName, ...(at ? { sha: at } : {}) };
  // Read once per opening, and again only on a CONFLICT (`reread`): an install's invalidation of the plugins
  // queries doesn't fetch the repository again under the open sheet, and a closed sheet keeps no copy for the next opening to show unread.
  const preview = useQuery({ ...orpc.plugins.preview.queryOptions({ input }), retry: false, staleTime: "static", gcTime: 0 });
  // A plugin changed since it was read: read it again, so the owner reviews what is there now.
  const [changed, setChanged] = useState<string | null>(null);
  const reread = (message: string) => {
    setChanged(message);
    // An earlier scanned version may no longer be offered: read the newest again.
    setAt(undefined);
    void preview.refetch();
  };
  // Scan again: the entry read again, and its scan asked for again.
  const [again, setAgain] = useState(false);
  const scanAgain = async () => {
    setAgain(true);
    try {
      const read = await api.plugins.preview({ ...input, scanAgain: true });
      queryClient.setQueryData(orpc.plugins.preview.queryKey({ input }), read);
      await restartScanPolls(queryClient);
    } catch (e) {
      setChanged(refusal(e, t("install.readFailed")));
    } finally {
      setAgain(false);
    }
  };
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-lg">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">
            {at ? t("install.titleAt", { name: visibleText(entryName), sha: at.slice(0, 7) }) : t("install.title", { name: visibleText(entryName) })}
          </SheetTitle>
          <SheetDescription>{t("install.description")}</SheetDescription>
        </SheetHeader>
        <div className="px-6 pb-6">
          {changed && (
            <p role="alert" className="mb-4 text-[13px] text-danger">
              {changed}
            </p>
          )}
          {preview.data ? (
            // A new read of other content starts the form over: nothing stays ticked from the old one. The same content
            // with another scan state (read again after its scan finished) keeps what was ticked and typed.
            <InstallForm
              key={preview.data.digest ?? preview.data.reviewed}
              description={description}
              picked={picked}
              again={again}
              onScanAgain={() => void scanAgain()}
              at={at}
              onOffered={setAt}
              marketplaceId={marketplaceId}
              entryName={entryName}
              preview={preview.data}
              onClose={onClose}
              onChanged={reread}
            />
          ) : preview.error ? (
            <p role="alert" className="text-[13px] text-danger">
              {refusal(preview.error, t("install.readFailed"))}
            </p>
          ) : (
            <p className="text-[13px] text-muted">{t("install.reading")}</p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function InstallForm({
  marketplaceId,
  entryName,
  preview,
  description,
  picked: preset,
  again,
  onScanAgain,
  at,
  onOffered,
  onClose,
  onChanged,
}: {
  marketplaceId: string;
  entryName: string;
  preview: Preview;
  description?: string | null;
  picked?: Picked;
  again: boolean;
  onScanAgain: () => void;
  /** The commit read, when the manager picked the earlier scanned version. */
  at?: string;
  onOffered: (sha: string) => void;
  onClose: () => void;
  onChanged: (message: string) => void;
}) {
  const { t } = useTranslation("plugins");
  const workspace = useWorkspaces().current;
  const manages = workspace?.role === "owner" || workspace?.role === "manager";
  const live = useLiveScan(preview.digest, asScan(preview.scan));
  const scan = live.scan;
  const text = useText();
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const install = useMutation(orpc.plugins.install.mutationOptions());
  const httpServers = preview.mcpServers.filter((s) => s.type === "http");
  const [skills, setSkills] = useState(() => new Set(preview.skills.map((s) => s.name).filter((n) => !preset || preset.skills.includes(n))));
  // Unticked: ticking a server is choosing to send its settings to the URL it shows.
  const [servers, setServers] = useState(() => new Set<string>());
  const [agents, setAgents] = useState(() => new Set(preset ? [] : preview.agents.map((a) => a.name)));
  const [harnessId, setHarnessId] = useState("");
  // Kept whole for the agents a manager grants it on their page: nothing to choose here.
  const native = preview.nativeAvailable;
  // Server name → `${VAR}` → value. Sent only for the ticked servers, never shown again.
  const [settings, setSettings] = useState<Record<string, Record<string, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [setupNotes, setSetupNotes] = useState<string[]>([]);
  // The definitions to set up with the install: their rights shown here, as no proposal shows them.
  const definitionPicks = useDefinitionPicks(preview.definitions, harnesses.data, true, preset?.setup);
  const setSetting = (server: string, name: string, value: string) => setSettings((prev) => ({ ...prev, [server]: { ...prev[server], [name]: value } }));

  async function submit(unscanned = false) {
    setError(null);
    const mcpServers = httpServers.map((s) => s.name).filter((n) => servers.has(n));
    try {
      const result = await install.mutateAsync({
        marketplaceId,
        entryName,
        ...(at ? { sha: at } : {}),
        skills: preview.skills.map((s) => s.name).filter((n) => skills.has(n)),
        mcpServers,
        reviewed: preview.reviewed,
        ...(unscanned ? { scan: "unscanned" as const } : acceptedScan(scan)),
        ...(native ? { nativeInstall: true } : {}),
        agents: preview.agents.map((a) => a.name).filter((n) => agents.has(n)),
        ...(agents.size > 0 ? { harnessId } : {}),
        settings: Object.fromEntries(mcpServers.flatMap((n) => (settings[n] ? [[n, settings[n]]] : []))),
        ...(definitionPicks.any ? { setup: definitionPicks.pick } : {}),
      });
      // What the setup didn't make: an item refused, or a definition left waiting. The plugin is installed, and Set up goes on from there.
      const notes = [
        ...(result.setup?.outcomes ?? [])
          .filter((o) => o.outcome === "refused")
          .map((o) => (o.error ? t("install.setupStopped", { error: text(o.error) }) : t("install.setupRefused"))),
        ...(result.setup?.waiting ?? []).map((w) => t("install.waiting", { definition: w.definition, reason: text(w.reason) })),
      ];
      setSetupNotes(notes);
      if (!notes.length) onClose();
    } catch (e) {
      const message = refusal(e, t("install.failed"));
      // Its scan finished, or changed, since it was shown: read again, and say so in the scan's words.
      if (scanChanged(e)) onChanged(t("scan.finishedMeanwhile"));
      else if (typeof e === "object" && e !== null && "code" in e && e.code === "CONFLICT") onChanged(message);
      else setError(message);
    }
  }

  const { definitions } = preview;
  const defined = definitions.primitives.length + definitions.agents.length + definitions.triggers.length;
  const picked = skills.size + servers.size + agents.size;
  // What the form needs before it can be sent, with a scan or without one.
  const complete = (picked > 0 || defined > 0 || native) && (agents.size === 0 || !!harnessId);
  const runsCode = preview.mcpServers.some((s) => s.type === "stdio") || preview.runsNatively.length > 0;
  const scanBlock = scan && preview.digest && preview.by && (
    <>
      {!manages && <p className="text-[13px] text-muted">{t("member.install", { workspace: workspace?.name ?? "" })}</p>}
      {at && scan.status !== "scanned" && <p className="text-[13px]">{t("scan.choice.relisted")}</p>}
      <PluginScan
        scan={scan}
        by={preview.by}
        digest={preview.digest}
        says={description}
        action="install"
        manages={manages}
        runsCode={runsCode}
        unknown={live.unknown}
        busy={install.isPending || again}
        ready={complete}
        offered={asScanned(preview.scannedVersion)}
        onScanAgain={onScanAgain}
        onUnscanned={() => void submit(true)}
        onOffered={() => preview.scannedVersion && onOffered(preview.scannedVersion.sha)}
      />
    </>
  );
  // Malware, or a member reading the scan: nothing to pick and no way to install it, only the scan and Close.
  if (scan && scanBlock && (!manages || (scan.status === "scanned" && scan.verdict === "malicious"))) {
    return (
      <div className="space-y-6">
        {scanBlock}
        <Button type="button" variant="secondary" onClick={onClose}>
          {t("blocked.close")}
        </Button>
      </div>
    );
  }
  if (setupNotes.length) {
    return (
      <div className="space-y-4">
        <p className="text-[13px]">{t("install.done")}</p>
        {setupNotes.length > 0 && (
          <div className="space-y-1 text-[13px]">
            <p>{t("install.notMade")}</p>
            <ul aria-label={t("install.notMadeLabel")} className="space-y-1 text-muted">
              {setupNotes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </div>
        )}
        <Button type="button" onClick={onClose}>
          {t("install.close")}
        </Button>
      </div>
    );
  }
  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {scanBlock}
      <Section id="install-skills" title={t("install.skills")}>
        {preview.skills.length === 0 ? (
          <p className="text-[13px] text-faint">{t("install.noSkill")}</p>
        ) : (
          <ul className="space-y-1">
            {preview.skills.map((s) => (
              <li key={s.name}>
                <Check
                  checked={skills.has(s.name)}
                  onChange={() => setSkills((prev) => toggled(prev, s.name))}
                  label={visibleText(s.name)}
                  detail={visibleText(s.description)}
                  mono
                />
              </li>
            ))}
          </ul>
        )}
      </Section>

      {!preview.community && <RunsNatively after={preview.runsNatively} />}

      <Section id="install-native" title={t("install.native")}>
        {preview.community ? (
          <CommunityNote />
        ) : (
          <p className="text-[13px] text-muted">{native ? t("install.nativeDetail") : t("install.nativeUnavailable")}</p>
        )}
      </Section>

      {preview.mcpServers.length > 0 && (
        <Section id="install-tools" title={t("install.servers")}>
          <p className="text-[12px] text-faint">{t("install.serversNote")}</p>
          <ul className="space-y-1">
            {preview.mcpServers.map((s) =>
              s.type === "http" ? (
                <li key={s.name} className="space-y-2">
                  <Check
                    checked={servers.has(s.name)}
                    onChange={() => setServers((prev) => toggled(prev, s.name))}
                    label={visibleText(s.name)}
                    detail={s.url == null ? t("install.httpServer") : visibleText(s.url)}
                  />
                  {servers.has(s.name) &&
                    s.settings.map((name) => (
                      <div key={name} className="pl-8">
                        <FormField label={visibleText(name)} htmlFor={`setting-${s.name}-${name}`}>
                          <Input
                            id={`setting-${s.name}-${name}`}
                            type="password"
                            autoComplete="off"
                            value={settings[s.name]?.[name] ?? ""}
                            onChange={(e) => setSetting(s.name, name, e.target.value)}
                            maxLength={4000}
                          />
                        </FormField>
                      </div>
                    ))}
                </li>
              ) : (
                <li key={s.name}>
                  <label className="flex items-start gap-2.5 px-2 py-1.5 opacity-60">
                    <input type="checkbox" disabled checked={false} onChange={() => undefined} className={box} />
                    <span>
                      <span className="block text-[13px] font-medium">{visibleText(s.name)}</span>
                      <span className="block text-[13px] text-muted">{t("install.commandServer")}</span>
                    </span>
                  </label>
                </li>
              ),
            )}
          </ul>
        </Section>
      )}

      {preview.agents.length > 0 && (
        <Section id="install-agents" title={t("install.agents")}>
          <ul className="space-y-1">
            {preview.agents.map((a) => (
              <li key={a.name}>
                <Check
                  checked={agents.has(a.name)}
                  onChange={() => setAgents((prev) => toggled(prev, a.name))}
                  label={visibleText(a.name)}
                  detail={a.description ? visibleText(a.description) : t("install.agent")}
                />
              </li>
            ))}
          </ul>
          {agents.size > 0 && (
            <FormField label={t("install.harness")} htmlFor="install-harness" hint={t("install.harnessHint")}>
              <Select value={harnessId} onValueChange={setHarnessId}>
                <SelectTrigger id="install-harness" className="w-full">
                  <SelectValue placeholder={t("install.pickHarness")} />
                </SelectTrigger>
                <SelectContent>
                  {harnesses.data?.map((h) => (
                    <SelectItem key={h.id} value={h.id}>
                      {h.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
          )}
          {agents.size > 0 && harnesses.data?.length === 0 && <p className="text-[13px] text-faint">{t("install.harnessFirst")}</p>}
        </Section>
      )}

      {defined > 0 && (
        <>
          <p className="text-[12px] text-faint">
            {definitions.description ? t("install.definitions", { description: visibleText(definitions.description) }) : t("install.definitionsDefault")}
          </p>
          {definitionPicks.sections}
        </>
      )}

      {preview.notImported.length > 0 && (
        <Section id="install-not-imported" title={t("install.notImported")}>
          <p className="text-[12px] text-faint">{t("install.notImportedNote")}</p>
          <ul className="space-y-0.5 rounded-xl bg-stripe p-1">
            {preview.notImported.map((n, i) => (
              <li key={i} className="px-3 py-2 text-[13px]">
                <span className="text-muted">{t(`component.${n.component}`)} </span>
                <span className="break-all font-mono">{visibleText(n.name)}</span>
                <span className="block text-faint">{text(n.reason)}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <SaveButton pending={install.isPending} disabled={!complete || definitionPicks.blank || !scanAllows(scan)}>
          {install.isPending ? t("install.installing") : t("install.submit")}
        </SaveButton>
        <Button type="button" variant="ghost" onClick={onClose}>
          {t("install.cancel")}
        </Button>
      </div>
    </form>
  );
}

/** A write refused because the scan it named isn't the content's scan now (`plugins.scan.changed`). */
export const scanChanged = (e: unknown) =>
  typeof e === "object" && e !== null && "data" in e && (e as { data?: { key?: string } }).data?.key === "plugins.scan.changed";
