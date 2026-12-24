import { visibleDeep } from "@dispand/domain/visible-text";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/button.tsx";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { AgentRights } from "../settings/PluginDefinitionPicks.tsx";
import { type NativeEntry, RunsNatively } from "../settings/PluginNative.tsx";
import { PluginScan, useProposedScan } from "../settings/PluginScan.tsx";

type Input = {
  marketplaceId?: string;
  entryName?: string;
  reviewed?: string;
  skills?: string[];
  setup?: { primitives?: string[]; agents?: { name: string; harnessId: string }[]; triggers?: string[] };
};

type CardFile = { path: string; size: number; text: string | null };
/** A community install as the server read it with the install's token (`plugins/community.ts`). */
type Community = {
  source: string;
  sha: string;
  path: string | null;
  tree: string | null;
  skills: {
    name: string;
    license: string | null;
    scripts: boolean;
    files: CardFile[];
    directory: { page: string; installs: number; audits: { provider: string; status: string; riskLevel?: string }[]; readAt: string } | null;
  }[];
};

type Shown = {
  agents?: Parameters<typeof AgentRights>[0]["d"][];
  /** What its native revision runs, as the server read it with the install's token. */ runsNatively?: NativeEntry[];
  community?: Community;
  /** What the install would store, whose scan the card reads live (`platform/tools.ts`). */ digest?: string;
};

/**
 * A proposed plugin install as its owner reads it: the entry, what it brings in, and what each
 * agent it makes may do, as the server read the plugin when it was proposed. The install carries
 * that read's token, so a plugin changed since installs nothing.
 */
export function PluginInstallItem({ input: askedInput, shown: askedShown }: { input: Input; shown: Shown | undefined }) {
  // Shown with its hidden characters written out (`visibleText`).
  const input = visibleDeep(askedInput);
  const shown = visibleDeep(askedShown);
  const { t } = useTranslation("questions");
  const format = useFormat();
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const setup = input.setup ?? {};
  // Matched by their names as they came (two can read the same once written out); `AgentRights` writes its own out.
  const agents = (askedInput.setup?.agents ?? []).map((a) => ({
    ...visibleDeep(a),
    key: a.name,
    definition: askedShown?.agents?.find((d) => d.name.toLowerCase() === a.name.toLowerCase()),
  }));
  const listed = (items: string[] | undefined) => (items?.length ? format.list(items) : t("plugin.none"));
  const lines: [string, string][] = [
    [t("plugin.plugin"), input.entryName ?? ""],
    [t("plugin.skills"), listed(input.skills)],
    [t("plugin.tables"), listed(setup.primitives)],
    [t("plugin.triggers"), listed(setup.triggers)],
  ];
  return (
    <div className="mt-2 space-y-2 text-[13px]">
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1.5">
        {lines.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted">{label}</dt>
            <dd className="min-w-0">{value}</dd>
          </div>
        ))}
      </dl>
      {shown?.digest && <Scan digest={shown.digest} runsCode={!!shown.runsNatively?.length} />}
      {agents.length > 0 && (
        <ul aria-label={t("plugin.agents")} className="space-y-2">
          {agents.map((a) => (
            <li key={a.key}>
              <span className="font-medium">{a.name}</span>{" "}
              <span className="text-muted">{t("plugin.on", { harness: harnesses.data?.find((h) => h.id === a.harnessId)?.name ?? t("plugin.aHarness") })}</span>
              {a.definition ? <AgentRights d={a.definition} /> : <p className="ml-7 text-[12px] text-danger">{t("plugin.unread")}</p>}
            </li>
          ))}
        </ul>
      )}
      {shown?.community && <CommunitySkills community={shown.community} />}
      {shown?.runsNatively && !shown.community && <RunsNatively after={askedShown!.runsNatively!} />}
      <p className="text-muted">{t("plugin.note")}</p>
    </div>
  );
}

/** The scan of what the install would store, read live; the choice to go on without it is the install sheet's (Install it myself…). */
function Scan({ digest, runsCode }: { digest: string; runsCode: boolean }) {
  const { scan, by } = useProposedScan(digest);
  if (!scan || !by) return null;
  return <PluginScan scan={scan} by={by} digest={digest} action="install" manages={false} runsCode={runsCode} />;
}

/**
 * Skills installed through the skill directory: third-party text that becomes an agent's instructions. Where it is read
 * from and at which commit, its license, whether it holds scripts, the directory's numbers, and every file whole.
 */
function CommunitySkills({ community }: Readonly<{ community: Community }>) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const commit = community.sha.slice(0, 7);
  return (
    <section aria-labelledby="community-skills" className="space-y-2 rounded-xl bg-stripe p-3">
      <h3 id="community-skills" className="font-medium">
        {t("plugin.community.title")}
      </h3>
      <p className="font-medium text-danger">{t("plugin.community.warning")}</p>
      <p className="text-muted">{t("plugin.community.steers")}</p>
      <p className="text-muted">{t("plugin.community.native")}</p>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1.5">
        <dt className="text-muted">{t("plugin.community.source")}</dt>
        <dd className="min-w-0 font-mono [overflow-wrap:anywhere]">
          {community.source}
          {community.path && ` › ${community.path}`}
        </dd>
        <dt className="text-muted">{t("plugin.community.commit")}</dt>
        <dd className="font-mono">
          {community.tree ? (
            <a href={community.tree} target="_blank" rel="noreferrer" className="underline" title={community.sha}>
              {commit}
            </a>
          ) : (
            <span title={community.sha}>{commit}</span>
          )}
        </dd>
      </dl>
      {community.skills.map((skill) => (
        <div key={skill.name} className="space-y-1.5 pt-2">
          <p className="font-medium">{skill.name}</p>
          <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1.5">
            <dt className="text-muted">{t("plugin.community.license")}</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere]">{skill.license ?? t("plugin.community.noLicense")}</dd>
            <dt className="text-muted">{t("plugin.community.directory")}</dt>
            <dd className="min-w-0">
              {skill.directory ? (
                <>
                  <a href={skill.directory.page} target="_blank" rel="noreferrer" className="underline">
                    {t("plugin.community.installs", { count: skill.directory.installs, installs: format.number(skill.directory.installs) })}
                  </a>
                  {skill.directory.audits.map((a) => (
                    <span key={a.provider} className="block">
                      {t("plugin.community.audit", { provider: a.provider, status: a.status })}
                    </span>
                  ))}
                  <span className="block text-muted">
                    {t("plugin.community.asOf", { site: new URL(skill.directory.page).host, date: format.date(skill.directory.readAt) })}
                  </span>
                </>
              ) : (
                t("plugin.community.notListed")
              )}
            </dd>
          </dl>
          {skill.scripts && <p className="font-medium">{t("plugin.community.scripts")}</p>}
          <ul aria-label={t("plugin.community.files", { skill: skill.name })}>
            {skill.files.map((file) => (
              <li key={file.path}>
                <SkillFile file={file} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

/** One file of a community skill: its path and size, opening to its text as plain text. */
function SkillFile({ file }: Readonly<{ file: CardFile }>) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  return (
    <Collapsible.Root>
      <Collapsible.Trigger asChild>
        <Button type="button" variant="ghost" className="group h-auto w-full justify-between px-1 text-left whitespace-normal">
          <span className="min-w-0 font-mono [overflow-wrap:anywhere]">
            {file.path} <span className="font-sans text-muted">{format.size(file.size)}</span>
          </span>
          <ChevronDown aria-hidden className="group-data-[state=open]:rotate-180" />
        </Button>
      </Collapsible.Trigger>
      <Collapsible.Content>
        {file.text === null ? (
          <p className="px-1 text-muted">{t("plugin.community.notText")}</p>
        ) : (
          <pre className="overflow-x-auto rounded-lg bg-hover p-2 text-[12px] break-words whitespace-pre-wrap">{file.text}</pre>
        )}
      </Collapsible.Content>
    </Collapsible.Root>
  );
}
