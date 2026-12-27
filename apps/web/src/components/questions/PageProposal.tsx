import { visibleText } from "@dispand/domain/visible-text";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Code, Play, TriangleAlert } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ASKABLE, closesExits, declared, destroys, manager, type PagePower, type PageShown, type Powers, reads, unclicked } from "@dispand/domain/pages/powers";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useText } from "../../lib/message.ts";
import { ArtifactFrame } from "../ArtifactFrame.tsx";
import { Button } from "../ui/button.tsx";
import type { ProposalView } from "./ProposalItems.tsx";

type Item = ProposalView["items"][number];

/** The one page a proposal makes, when that is all it does: it has a card of its own. Null for any other, and once retention removed its title. */
export function pageOf(proposal: ProposalView): (Item & { title: string }) | null {
  const [item] = proposal.items;
  const title = (item?.input as { title?: unknown } | null)?.title;
  return proposal.items.length === 1 && item?.tool === "pages_build" && typeof title === "string" ? { ...item, title } : null;
}

/** What approving a new page gives, in the app's own words, and the page itself: the agent's words say nothing here. */
export function PageProposal({ page, names, asked }: { page: Item & { title: string }; names: ProposalView["names"]; asked: boolean }) {
  const { t } = useTranslation("questions");
  // The next version of a page: named as it is now, whatever the agent calls it.
  const { changes } = page.input as { changes?: { pageId: string } };
  return (
    <>
      <p className="font-heading text-xl leading-snug font-semibold tracking-[-0.035em] sm:text-2xl">
        {changes ? t("proposal.page.changeTitle", { title: names[changes.pageId]?.name ?? page.title }) : t("proposal.page.title", { title: page.title })}
      </p>
      <PagePowers page={page} names={names} />
      {asked && <PagePreview page={page} />}
    </>
  );
}

/** Everything the page may do once approved, what can lose data first, one line for each power it declares, and who may use it. */
export function PagePowers({ page, names }: { page: Item; names: ProposalView["names"] }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const text = useText();
  const given = powersOf(page);
  const powers = declared(given);
  const starts = (page.shown as PageShown | undefined)?.starts ?? [];
  // A table deleted since it was proposed has no name left, and its id would tell a person nothing.
  const nameOf = (id: string) => names[id]?.name ?? (id.startsWith("tbl_") ? t("proposal.deleted.table") : id);
  const line = (power: PagePower) => {
    const on = given[power]!;
    const tables = Array.isArray(on) ? format.list(on.map(nameOf)) : t("proposal.page.allTables");
    // An agent's button or trigger, with whose it is; a workflow has its name alone; a whole agent, every trigger of it.
    const named = (id: string) => [nameOf(id), names[id]?.detail && text(names[id].detail)].filter(Boolean).join(" ");
    if (power === "askApproval") {
      // Whom it may ask, and each change it may ask them for, on its tables.
      const { to, changes } = on as NonNullable<Powers["askApproval"]>;
      const asked = ASKABLE.filter((change) => changes[change]).map((change) => {
        const onTables = changes[change]!;
        return t(`proposal.page.asked.${change}`, { tables: Array.isArray(onTables) ? format.list(onTables.map(nameOf)) : t("proposal.page.allTables") });
      });
      // A team said as one, never mistaken for a person of the same name.
      const whom = (id: string) => (names[id]?.kind === "team" ? t("proposal.page.team", { name: nameOf(id) }) : nameOf(id));
      return <li key={power}>{t("proposal.page.powers.askApproval", { names: format.list(to.map(whom)), tables: format.list(asked) })}</li>;
    }
    if (power === "installPlugins") {
      // Each entry as it was read when proposed: its marketplace and commit, which its token binds, and the skills it installs.
      const shown = (page.shown as PageShown | undefined)?.plugins ?? [];
      const each = (on as NonNullable<Powers["installPlugins"]>).plugins.map((p) => {
        const read = shown.find((s) => s.marketplaceId === p.marketplaceId && s.entryName === p.entryName);
        const named = { plugin: p.entryName, marketplace: read?.marketplace, skills: format.list(p.skills) };
        // In a page's history: the commit its token binds, which it installs or nothing; a marketplace removed since, said so.
        if (!read?.marketplace) return t("proposal.page.pluginGone", named);
        if (!read.sha) return t("proposal.page.pluginApproved", named);
        const commit = read.sha.slice(0, 7);
        // Listed by the marketplace, held in another repository: the one its token binds is named too.
        return read.source ? t("proposal.page.pluginElsewhere", { ...named, source: read.source, commit }) : t("proposal.page.plugin", { ...named, commit });
      });
      return <li key={power}>{t("proposal.page.powers.installPlugins", { plugins: format.list(each) })}</li>;
    }
    if (power === "invitePeople") {
      // Each address it may invite, as typed, with the role it gives: the page can invite no other.
      const { people } = on as NonNullable<Powers["invitePeople"]>;
      // An address is a manager's to see: anyone else is told only that there is one (`withoutAddresses`).
      const invited = people.map((p) =>
        t("proposal.page.invited", { email: p.email || t("proposal.page.hiddenAddress"), role: t(`proposal.page.roles.${p.role}`) }),
      );
      return <li key={power}>{t("proposal.page.powers.invitePeople", { people: format.list(invited) })}</li>;
    }
    const switched = power === "switchTriggers" ? (on as NonNullable<Powers["switchTriggers"]>) : undefined;
    const started = Array.isArray(on)
      ? format.list(on.map(named))
      : switched
        ? format.list([...(switched.triggers ?? []).map(named), ...(switched.agents ?? []).map((id) => t("proposal.page.everyTrigger", { agent: nameOf(id) }))])
        : "";
    const said = t(`proposal.page.powers.${power}`, { tables, names: started });
    // One that destroys with manager rights says so on its own line, apart from what members may destroy.
    return <li key={power}>{destroys(power) && manager(power) ? t("proposal.page.managerPart", { power: said }) : said}</li>;
  };
  const losing = powers.filter(destroys);
  // After the ones that destroy, those that use the opener's manager rights, under their own heading.
  const managing = powers.filter((power) => !destroys(power) && manager(power));
  const others = powers.filter((power) => !destroys(power) && !manager(power));
  // One that destroys may use manager rights too: what the card says of them holds whatever heading it is under.
  const usesManager = powers.some(manager);
  const onlyReads = powers.every(reads);
  // What its code reads with no click, of the powers that change Dispand on one: said in one sentence, whatever heading they are under.
  const unasked = powers.flatMap(unclicked);
  return (
    <div className="flex flex-col gap-2 text-[14px] [overflow-wrap:anywhere]">
      {losing.length > 0 && (
        <div className="flex gap-2 rounded-xl bg-danger/8 px-3 py-2.5">
          <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-danger" />
          <div className="flex min-w-0 flex-col gap-1">
            <p className="font-semibold text-danger">{t("proposal.page.destroys")}</p>
            <ul className="list-disc pl-5">{losing.map(line)}</ul>
            <p>{t("proposal.page.undone")}</p>
          </div>
        </div>
      )}
      {managing.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="font-semibold">{t("proposal.page.manager")}</p>
          <ul className="list-disc pl-5">{managing.map(line)}</ul>
          <p>{t("proposal.page.managerNote")}</p>
          {/* What agents are told reaches every Job and every member: said plainly, and louder beside the Audit it could copy. */}
          {/* The card hides nothing the page's own code and its Job's transcript may show everyone. */}
          {powers.includes("invitePeople") && <p>{t("proposal.page.invitedVisible")}</p>}
          {powers.includes("changeAgents") && (
            <p className={powers.includes("readAudit") ? "font-semibold text-danger" : undefined}>
              {t(powers.includes("readAudit") ? "proposal.page.agentsInstructionsAudit" : "proposal.page.agentsInstructions")}
            </p>
          )}
        </div>
      )}
      {managing.length === 0 && usesManager && <p>{t("proposal.page.managerOnlyNote")}</p>}
      {unasked.length > 0 && <p>{t("proposal.page.readsUnasked", { reads: format.list(unasked.map((call) => t(`proposal.page.unclicked.${call}`))) })}</p>}
      {others.length + starts.length > 0 && (
        <div className="flex flex-col gap-1">
          <p>{t(losing.length > 0 ? "proposal.page.also" : "proposal.page.can")}</p>
          <ul className="list-disc pl-5">
            {others.filter((power) => power !== "read").map(line)}
            {starts.map(({ agentId, tableIds }) => (
              <li key={agentId}>{t("proposal.page.starts", { agent: nameOf(agentId), tables: format.list(tableIds.map(nameOf)) })}</li>
            ))}
            {others.filter((power) => power === "read").map(line)}
          </ul>
        </div>
      )}
      {onlyReads && <p>{t(powers.length > 0 ? "proposal.page.onlyReads" : "proposal.page.noPowers")}</p>}
      <p>{t(onlyReads ? "proposal.page.who" : usesManager ? "proposal.page.whoManager" : "proposal.page.whoDoes")}</p>
    </div>
  );
}

const powersOf = (page: Item) => (page.input as { powers?: Powers } | null)?.powers ?? {};

/**
 * The page as it will run once approved: same code, same policy. Nobody approved it yet, so it starts on a click, as any
 * artifact does (docs/security/browser.md), and its code can be read without running it.
 */
export function PagePreview({ page }: { page: Item }) {
  const { code } = page;
  const { t } = useTranslation(["questions", "chat"]);
  const [running, setRunning] = useState(false);
  const [failed, setFailed] = useState(false);
  const [showCode, setShowCode] = useState(false);
  if (code === undefined)
    return (
      <p role="alert" className="text-[13px] text-danger">
        {t("proposal.page.unread")}
      </p>
    );
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {running ? (
        <div role="group" aria-label={t("proposal.page.preview")} className="min-w-0 rounded-2xl bg-soft p-2">
          <ArtifactFrame code={code} onFailed={() => setFailed(true)} approved closed={closesExits(powersOf(page))} />
          {failed && (
            <p role="status" className="p-2 text-[13px] text-danger">
              {t("proposal.page.broken")}
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-col items-start gap-2 rounded-lg bg-soft p-3">
          <Button type="button" variant="outline" onClick={() => setRunning(true)}>
            <Play aria-hidden />
            {t("proposal.page.try")}
          </Button>
          <p className="text-[13px] text-muted">{t("proposal.page.tryWarning")}</p>
          {Object.keys(powersOf(page)).length > 0 && <p className="text-[13px] text-muted">{t("proposal.page.examples")}</p>}
        </div>
      )}
      <Button type="button" size="sm" variant="ghost" className="self-start" aria-expanded={showCode} onClick={() => setShowCode(!showCode)}>
        <Code aria-hidden />
        {t(showCode ? "chat:artifactHideCode" : "chat:artifactShowCode")}
      </Button>
      {/* Literal text: React writes it as a text node, so the markup creates no element. */}
      {showCode && (
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-soft p-3 font-mono text-[12px]">{visibleText(code)}</pre>
      )}
    </div>
  );
}

/** A page made of an approved proposal, as it is now; `children` once it is deleted. */
export function PageReady({ id, children }: { id: string; children?: ReactNode }) {
  const { t } = useTranslation("questions");
  // Read again as the page is made: the sidebar shows this list.
  const pages = useQuery({ ...orpc.pages.list.queryOptions(), refetchOnMount: "always" });
  const page = pages.data?.find((p) => p.id === id);
  if (!page) return pages.data && children;
  return (
    <div className="flex flex-col items-start gap-1">
      <p className="text-[15px] font-semibold">{t("proposal.page.ready", { title: page.title })}</p>
      {page.pinnedAt && <p className="text-[13px] text-muted">{t("proposal.page.pinned")}</p>}
      <Button asChild className="mt-2">
        <Link to="/p/$pageId" params={{ pageId: id }}>
          {t("proposal.page.open")}
        </Link>
      </Button>
    </div>
  );
}
