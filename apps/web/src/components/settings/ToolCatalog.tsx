import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowLeft, Search } from "lucide-react";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { api } from "../../lib/api.ts";
import { orpc } from "../../lib/api.ts";
import { ImapForm, MAIL_ENTRIES, MailChooser } from "./MailConnect.tsx";
import { FormField } from "./parts.tsx";
import { errorMessage, type Tool } from "./ToolSheet.tsx";

type Entry = Awaited<ReturnType<typeof api.tools.catalog>>[number];

/** The order of the list's groups; every group the catalog uses must be here. */
const GROUP_ORDER: Record<Entry["group"], true> = {
  mail: true,
  chat: true,
  files: true,
  projects: true,
  customers: true,
  code: true,
  web: true,
  automation: true,
};

type Props = {
  onClose: () => void;
  /** An HTTP entry was installed: the new tool. */
  onInstalled: (tool: Tool) => void;
  /** A runner entry's snippet is in a runner's config: pick that runner. */
  onPickRunner: (suggested: { name: string; runnerTool: string; catalogId: string }) => void;
};

/** "Browse catalog": search the built-in entries, then install one. Mount it only while open. */
export function ToolCatalog({ onClose, onInstalled, onPickRunner }: Props) {
  const { t } = useTranslation("tools");
  const [query, setQuery] = useState("");
  // "mail" is the "Connect your mail" chooser, "imap" its form for other providers.
  const [entry, setEntry] = useState<Entry | "mail" | "imap" | null>(null);
  // The whole catalog once: the search covers the summaries and group names in the person's language.
  const entries = useQuery(orpc.tools.catalog.queryOptions({ input: {} }));
  const summary = (e: Entry) => t(`catalog.summaries.${e.id}` as never, { defaultValue: e.description });
  const words = query.trim().toLocaleLowerCase();
  const shown = (entries.data ?? []).filter(
    (e) => !words || [e.name, summary(e), t(`catalog.groups.${e.group}`), e.description].some((text) => text.toLocaleLowerCase().includes(words)),
  );
  // The mail entries are reached through the Mail card's chooser, at the top of the mail group.
  const listed = shown.filter((e) => !MAIL_ENTRIES.includes(e.id));
  const mail = { name: t("mail.card"), description: t("mail.cardDetail") };
  const mailListed =
    !!entries.data &&
    (!words ||
      shown.some((e) => MAIL_ENTRIES.includes(e.id)) ||
      `${mail.name} ${mail.description} gmail google imap outlook microsoft`.toLocaleLowerCase().includes(words));
  const groups = Object.keys(GROUP_ORDER)
    .map((group) => ({ group: group as Entry["group"], items: listed.filter((e) => e.group === group) }))
    .filter((g) => g.items.length > 0 || (g.group === "mail" && mailListed));
  const title = entry === "mail" ? t("mail.title") : entry === "imap" ? t("mail.otherTitle") : entry ? entry.name : t("catalog.title");
  const description = entry === "mail" ? t("mail.lede") : entry === "imap" ? t("mail.otherLede") : entry ? entry.description : t("catalog.description");
  const microsoft = entries.data?.find((e) => e.id === "microsoft-mail");

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-lg">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">{title}</SheetTitle>
          <SheetDescription>{description}</SheetDescription>
        </SheetHeader>
        <div className="px-6 pb-6">
          {entry === "mail" ? (
            <div className="space-y-5">
              <Button type="button" variant="ghost" size="sm" onClick={() => setEntry(null)}>
                <ArrowLeft /> {t("catalog.all")}
              </Button>
              <MailChooser entries={entries.data ?? []} onPick={setEntry} onOther={() => setEntry("imap")} />
            </div>
          ) : entry === "imap" ? (
            <ImapForm {...(microsoft ? { microsoft } : {})} onPick={setEntry} onBack={() => setEntry("mail")} onInstalled={onInstalled} />
          ) : entry ? (
            <div className="space-y-5">
              <Button type="button" variant="ghost" size="sm" onClick={() => setEntry(null)}>
                <ArrowLeft /> {t("catalog.all")}
              </Button>
              {entry.kind === "http" ? <InstallHttp entry={entry} onInstalled={onInstalled} /> : <InstallRunner entry={entry} onPickRunner={onPickRunner} />}
              {entry.docs && (
                <p className="text-[13px] text-muted">
                  <Trans t={t} i18nKey="catalog.docs" values={{ docs: entry.docs }} components={[<code className="font-mono text-[12.5px]" />]} />
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-5">
              <div className="relative">
                <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" />
                <Input
                  aria-label={t("catalog.search")}
                  placeholder={t("catalog.searchPlaceholder")}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  maxLength={100}
                  className="pl-9"
                />
              </div>
              {groups.map(({ group, items }) => (
                <section key={group} aria-labelledby={`catalog-group-${group}`} className="space-y-1.5">
                  <h3 id={`catalog-group-${group}`} className="px-1 text-[13px] font-medium text-muted">
                    {t(`catalog.groups.${group}`)}
                  </h3>
                  <ul className="space-y-1 rounded-xl bg-stripe p-1">
                    {group === "mail" && mailListed && (
                      <li>
                        <button
                          type="button"
                          onClick={() => setEntry("mail")}
                          className="min-h-11 w-full rounded-lg px-4 py-2.5 text-left transition hover:bg-hover"
                        >
                          <span className="block text-[15px] font-medium">{mail.name}</span>
                          <span className="block text-[13px] text-muted">{mail.description}</span>
                        </button>
                      </li>
                    )}
                    {items.map((e) => (
                      <li key={e.id}>
                        <button
                          type="button"
                          onClick={() => setEntry(e)}
                          className="min-h-11 w-full rounded-lg px-4 py-2.5 text-left transition hover:bg-hover"
                        >
                          <span className="block text-[15px] font-medium">{e.name}</span>
                          <span className="block text-[13px] text-muted">{summary(e)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
              {entries.data && listed.length === 0 && !mailListed && <p className="px-1 text-[13px] text-muted">{t("catalog.noMatch", { query })}</p>}
              {entries.error && (
                <p role="alert" className="text-[13px] text-danger">
                  {t("catalog.failed")}
                </p>
              )}
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function InstallHttp({ entry, onInstalled }: { entry: Extract<Entry, { kind: "http" }>; onInstalled: (tool: Tool) => void }) {
  const { t } = useTranslation("tools");
  const { list } = useFormat();
  const [name, setName] = useState(entry.name);
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const install = useMutation(orpc.tools.installFromCatalog.mutationOptions());

  async function submit() {
    setError(null);
    try {
      const result = await install.mutateAsync({ catalogId: entry.id, name, settings });
      if ("tool" in result) onInstalled(result.tool);
    } catch (e) {
      setError(errorMessage(e, t("catalog.installFailed")));
    }
  }

  const client = entry.oauth?.client;
  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <FormField label={t("catalog.name")} htmlFor="catalog-name">
        <Input id="catalog-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required />
      </FormField>
      {entry.settings.map((s) => (
        <FormField key={s.key} label={s.label} htmlFor={`catalog-${s.key}`} hint={t("catalog.settingHint", { help: s.help })}>
          <Input
            id={`catalog-${s.key}`}
            type="password"
            autoComplete="off"
            value={settings[s.key] ?? ""}
            onChange={(e) => setSettings((v) => ({ ...v, [s.key]: e.target.value }))}
            maxLength={4000}
            required
          />
        </FormField>
      ))}
      {entry.oauth && (
        <p className="text-[14px]">
          {client === "registers" || client === "own" || client === "google" || client === "microsoft"
            ? t(`catalog.oauth.${client}`)
            : t("catalog.oauth.provided", { vendor: entry.name })}
          {entry.oauth.scopes.length > 0 && ` ${t("catalog.oauthScopes", { scopes: list(entry.oauth.scopes.map((s) => s.split("/").at(-1)!)) })}`}
        </p>
      )}
      <p className="text-[13px] text-muted">{t(entry.inProcess ? "catalog.inProcess" : "catalog.http")}</p>
      <p className="break-all text-[12px] text-faint">{t("catalog.calls", { url: entry.url })}</p>
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      <SaveButton pending={install.isPending} disabled={!name.trim()}>
        {t("catalog.install")}
      </SaveButton>
    </form>
  );
}

/** What the runner snippet holds in place of the key (`installFromCatalog`). */
const KEY_PLACEHOLDER = "<your key>";

function InstallRunner({ entry, onPickRunner }: { entry: Extract<Entry, { kind: "runner" }>; onPickRunner: Props["onPickRunner"] }) {
  const { t } = useTranslation("tools");
  const install = useQuery({ ...orpc.tools.installFromCatalog.queryOptions({ input: { catalogId: entry.id, settings: {} } }), staleTime: Infinity });
  const snippet = install.data && "runnerSnippet" in install.data ? install.data.runnerSnippet : null;
  let steps: "catalog.runnerSteps" | "catalog.runnerStepsKey" | "catalog.runnerStepsImage" =
    entry.server.env.length > 0 ? "catalog.runnerStepsKey" : "catalog.runnerSteps";
  if (entry.server.sandbox) steps = "catalog.runnerStepsImage";
  // A runner tool with its own image: its snippet only once a runner takes it, since an older one refuses its whole config with it.
  const runners = useQuery({ ...orpc.runners.list.queryOptions({ refetchInterval: 5000 }), enabled: !!entry.server.sandbox });
  const held = !!entry.server.sandbox && !runners.data?.some((r) => r.sandboxImages);
  return (
    <div className="space-y-3">
      <p className="text-[14px]">
        <Trans
          t={t}
          i18nKey={steps}
          values={{ name: entry.name }}
          components={[<code className="font-mono text-[13px]" />, <code className="font-mono text-[13px]" />, <span>{KEY_PLACEHOLDER}</span>]}
        />
      </p>
      {held && (
        <p role="note" className="text-[14px]">
          {t("catalog.runnerUpdateFirst")}
        </p>
      )}
      {snippet && !held && (
        <pre
          aria-label={t("catalog.snippet", { name: entry.name })}
          className="overflow-x-auto whitespace-pre rounded-lg border border-line bg-bg p-3 font-mono text-[12.5px]"
        >
          {snippet}
        </pre>
      )}
      {snippet && !held && (
        <Button type="button" variant="ghost" size="sm" onClick={() => void navigator.clipboard?.writeText(snippet)}>
          {t("catalog.copy")}
        </Button>
      )}
      <p className="text-[13px] text-muted">{t("catalog.pickNote", { name: entry.name })}</p>
      <Button type="button" onClick={() => onPickRunner({ name: entry.name, runnerTool: entry.id, catalogId: entry.id })}>
        {t("catalog.pick")}
      </Button>
    </div>
  );
}
