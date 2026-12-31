import { knownServers, mailTool } from "@dispand/domain/tools/mail/address";
import { useMutation } from "@tanstack/react-query";
import { ArrowLeft, AtSign, ChevronRight, Mail } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SaveButton } from "@/components/ui/save";
import type { api } from "../../lib/api.ts";
import { orpc } from "../../lib/api.ts";
import { AgentsAllowed } from "./OwnAccount.tsx";
import { FormField } from "./parts.tsx";
import { refusal } from "../../lib/refusal.ts";
import type { Tool } from "./ToolSheet.tsx";

type Entry = Awaited<ReturnType<typeof api.tools.catalog>>[number];

/** Why a tools procedure refused, when it says; else `fallback` (as the tool page's, which imports this file). */
const errorMessage = (e: unknown, fallback: string) => refusal(e, fallback, ["BAD_REQUEST", "CONFLICT", "FORBIDDEN"]);

/** The catalog entries the mail chooser opens: Google's, Microsoft's once it ships, and any other provider by IMAP. */
export const MAIL_ENTRIES = ["gmail", "microsoft-mail", "imap"];

/** "Connect your mail": one choice per way in. Google and Microsoft open their catalog entry; Other opens the IMAP form. */
export function MailChooser({ entries, onPick, onOther }: { entries: Entry[]; onPick: (entry: Entry) => void; onOther: () => void }) {
  const { t } = useTranslation("tools");
  const google = entries.find((e) => e.id === "gmail");
  const microsoft = entries.find((e) => e.id === "microsoft-mail");
  const choices = [
    ...(google ? [{ key: "google", icon: <Mail aria-hidden />, name: t("mail.google"), detail: t("mail.googleDetail"), open: () => onPick(google) }] : []),
    ...(microsoft
      ? [{ key: "microsoft", icon: <Mail aria-hidden />, name: t("mail.microsoft"), detail: t("mail.microsoftDetail"), open: () => onPick(microsoft) }]
      : []),
    { key: "other", icon: <AtSign aria-hidden />, name: t("mail.other"), detail: t("mail.otherDetail"), open: onOther },
  ];
  return (
    <div className="space-y-4">
      <ul className="space-y-0.5 rounded-xl bg-stripe p-1">
        {choices.map((c) => (
          <li key={c.key}>
            <button
              type="button"
              onClick={c.open}
              className="flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-hover [&>svg]:size-5 [&>svg]:shrink-0"
            >
              {c.icon}
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-medium">{c.name}</span>
                <span className="block text-[13px] text-muted">{c.detail}</span>
              </span>
              <ChevronRight aria-hidden className="text-faint" />
            </button>
          </li>
        ))}
      </ul>
      <p className="text-[13px] text-muted">{t("mail.workspace")}</p>
    </div>
  );
}

const DEFAULT_PORTS = { imapPort: "993", smtpPort: "587" };

const ACCOUNTS = ["private", "shared"] as const;
type Account = (typeof ACCOUNTS)[number];

/** "Private or shared?", as an OAuth tool's Connect asks it: a new mailbox tool of each person's own, or one shared. */
function AccountChoice({ account, onChange }: Readonly<{ account: Account; onChange: (account: Account) => void }>) {
  const { t } = useTranslation("tools");
  const id = useId();
  return (
    <fieldset className="space-y-1">
      <legend className="mb-1.5 text-[14px] font-medium">{t("own.connectDialog.question")}</legend>
      {ACCOUNTS.map((key) => (
        <label key={key} className="flex min-h-11 items-start gap-3 py-1.5 text-[14px]">
          <input
            type="radio"
            name={`${id}-account`}
            value={key}
            checked={account === key}
            onChange={() => onChange(key)}
            aria-describedby={`${id}-${key}`}
            className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
          />
          <span>
            {t(`own.connectDialog.${key}`)}
            <span id={`${id}-${key}`} className="block text-[12px] text-faint">
              {t(`own.connectDialog.${key}Text`)}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** Any other provider: an address and an app password; the servers Dispand knows, or the ones entered. */
type ServerField = "imapHost" | "smtpHost" | "imapPort" | "smtpPort" | "user";
const SERVER_ROWS = [
  ["imapHost", "imapPort"],
  ["smtpHost", "smtpPort"],
] as const;
const USER_FIELD = "user";
const SERVER_LABELS = {
  imapHost: "mail.imapHost",
  imapPort: "mail.port",
  smtpHost: "mail.smtpHost",
  smtpPort: "mail.port",
  user: "mail.user",
} as const;
const NUMERIC = "numeric";
const domainOf = (address: string) =>
  address
    .slice(address.lastIndexOf("@") + 1)
    .trim()
    .toLowerCase();

/**
 * An address and an app password: a new mailbox tool, private (each person's own mailbox, theirs first) or shared, or with `toolId`, the
 * person's own mailbox on the workspace's tool of private mailboxes.
 */
export function ImapForm({
  microsoft,
  toolId,
  runId,
  onPick,
  onBack,
  onInstalled,
}: Readonly<{
  microsoft?: Entry;
  toolId?: string;
  /** The conversation whose setup card connects it: its agent carries on once it is connected. */
  runId?: string | undefined;
  onPick?: (entry: Entry) => void;
  onBack?: () => void;
  onInstalled: (tool: Tool) => void;
}>) {
  const { t } = useTranslation("tools");
  // Its fields' ids: the setup card and the bar's panel may show two at once.
  const id = useId();
  const [account, setAccount] = useState<Account>("private");
  const connectOwn = useMutation(orpc.tools.connectMailbox.mutationOptions());
  const [address, setAddress] = useState("");
  const [password, setPassword] = useState("");
  const [manual, setManual] = useState(false);
  const [servers, setServers] = useState({ imapHost: "", smtpHost: "", user: "", ...DEFAULT_PORTS });
  const [error, setError] = useState<string | null>(null);
  const install = useMutation(orpc.tools.installFromCatalog.mutationOptions());

  const known = knownServers(address);
  const checked = mailTool({ address, password });
  const outlook = "key" in checked && checked.key === "tools.mail.useMicrosoft";
  const unknownDomain = "key" in checked && checked.key === "tools.mail.servers" ? checked.values.domain : null;
  const showServers = manual || unknownDomain !== null;

  // A password and servers entered for one domain are never another's.
  function changeAddress(next: string) {
    if (domainOf(next) !== domainOf(address)) {
      setPassword("");
      setManual(false);
      setServers({ imapHost: "", smtpHost: "", user: "", ...DEFAULT_PORTS });
    }
    setAddress(next);
  }

  function change() {
    if (known)
      setServers((s) => ({ ...s, imapHost: known.imap.host, imapPort: String(known.imap.port), smtpHost: known.smtp.host, smtpPort: String(known.smtp.port) }));
    setManual(true);
  }

  async function submit() {
    setError(null);
    const settings = { address, password, ...(showServers ? { ...servers, user: servers.user || address } : {}) };
    try {
      if (toolId) return onInstalled(await connectOwn.mutateAsync({ id: toolId, settings, ...(runId ? { runId } : {}) }));
      const result = await install.mutateAsync({ catalogId: "imap", settings, signInMode: account });
      if ("tool" in result) onInstalled(result.tool);
    } catch (e) {
      setError(errorMessage(e, t("catalog.installFailed")));
    }
  }

  const server = (key: ServerField) => (
    <FormField key={key} label={t(SERVER_LABELS[key])} htmlFor={`${id}-${key}`}>
      <Input
        id={`${id}-${key}`}
        value={servers[key]}
        onChange={(e) => setServers((s) => ({ ...s, [key]: e.target.value }))}
        autoComplete="off"
        spellCheck={false}
        maxLength={key.endsWith("Port") ? 5 : 253}
        inputMode={key.endsWith("Port") ? NUMERIC : undefined}
        placeholder={key === "user" ? address : undefined}
        required={key !== "user"}
      />
    </FormField>
  );

  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {onBack && (
        <Button type="button" variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft /> {t("mail.back")}
        </Button>
      )}
      <FormField label={t("mail.address")} htmlFor={`${id}-address`}>
        <Input
          id={`${id}-address`}
          type="email"
          autoComplete="email"
          value={address}
          onChange={(e) => changeAddress(e.target.value)}
          maxLength={320}
          required
        />
      </FormField>
      {outlook ? (
        <div className="space-y-3 rounded-xl bg-stripe px-4 py-3 text-[14px]">
          <p>{microsoft && onPick ? t("mail.outlook") : t("mail.outlookRunner")}</p>
          {microsoft && onPick && (
            <Button type="button" onClick={() => onPick(microsoft)}>
              {t("mail.useMicrosoft")}
            </Button>
          )}
        </div>
      ) : (
        <>
          <FormField label={t("mail.password")} htmlFor={`${id}-password`}>
            <Input
              id={`${id}-password`}
              type="password"
              autoComplete="off"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              maxLength={4000}
              required
            />
          </FormField>
          {known && !manual && (
            <p className="rounded-xl bg-stripe px-4 py-3 text-[13px] text-muted">
              {t("mail.found", { domain: known.domain, imap: known.imap.host, smtp: known.smtp.host })}{" "}
              <button type="button" onClick={change} className="font-medium text-accent underline-offset-4 hover:underline">
                {t("mail.change")}
              </button>
            </p>
          )}
          {showServers && (
            <fieldset className="space-y-4">
              <legend className="mb-2 text-[14px]">{unknownDomain ? t("mail.unknown", { domain: unknownDomain }) : t("mail.servers")}</legend>
              {SERVER_ROWS.map((row) => (
                <div key={row[0]} className="grid grid-cols-[1fr_6rem] gap-3">
                  {row.map(server)}
                </div>
              ))}
              {server(USER_FIELD)}
              <p className="text-[13px] text-muted">{t("mail.ports")}</p>
            </fieldset>
          )}
          {!toolId && <AccountChoice account={account} onChange={setAccount} />}
          {error && (
            <p role="alert" className="text-[13px] text-danger">
              {error}
            </p>
          )}
          <SaveButton pending={install.isPending || connectOwn.isPending}>{t("mail.connect")}</SaveButton>
        </>
      )}
    </form>
  );
}

/**
 * The person's own mailbox on the workspace's tool of private mailboxes: whether it is connected, and the form that connects it, or another in
 * its place. Nobody else's is shown, nor theirs to anyone.
 */
export function OwnMailbox({ tool, runId, onSaved }: Readonly<{ tool: Tool; runId?: string | undefined; onSaved: (tool: Tool) => void }>) {
  const { t } = useTranslation("tools");
  const id = useId();
  const connected = tool.mine?.status === "connected";
  const [changing, setChanging] = useState(false);
  const disconnect = useMutation(orpc.tools.disconnectMine.mutationOptions({ onSuccess: onSaved }));
  return (
    <section aria-labelledby={`${id}-title`} className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={`${id}-title`} className="text-[15px] font-medium">
          {t("own.title")} <span className="text-[13px] font-normal text-muted">{t(`own.status.${connected ? "connected" : "none"}`)}</span>
        </h2>
        {connected && (
          <span className="flex flex-wrap gap-2">
            {!changing && (
              <Button type="button" variant="outline" size="sm" onClick={() => setChanging(true)}>
                {t("mail.otherTitle")}
              </Button>
            )}
            <Button type="button" variant="outline" size="sm" disabled={disconnect.isPending} onClick={() => disconnect.mutate({ id: tool.id })}>
              {t("own.disconnect")}
            </Button>
          </span>
        )}
      </div>
      {disconnect.isError && (
        <p role="alert" className="text-[13px] text-danger">
          {errorMessage(disconnect.error, t("own.disconnectFailed"))}
        </p>
      )}
      {connected && <AgentsAllowed row={tool} />}
      {(!connected || changing) && (
        <ImapForm
          toolId={tool.id}
          runId={runId}
          onInstalled={(saved) => {
            setChanging(false);
            onSaved(saved);
          }}
        />
      )}
    </section>
  );
}
