import { knownServers, mailTool } from "@dispand/domain/tools/mail/address";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowLeft, AtSign, ChevronRight, Mail } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SaveButton } from "@/components/ui/save";
import type { api } from "../../lib/api.ts";
import { orpc } from "../../lib/api.ts";
import { FormField } from "./parts.tsx";
import { errorMessage, type Tool } from "./ToolSheet.tsx";

type Entry = Awaited<ReturnType<typeof api.tools.catalog>>[number];

/** The catalog entries the mail chooser opens: Google's, Microsoft's once it ships, and any other provider by IMAP. */
export const MAIL_ENTRIES = ["gmail", "microsoft-mail", "imap"];

/** "Connect your mail": one choice per way in. Google and Microsoft open their catalog entry; Other opens the IMAP form. */
export function MailChooser({ entries, onPick, onOther }: { entries: Entry[]; onPick: (entry: Entry) => void; onOther: () => void }) {
  const { t } = useTranslation("tools");
  const google = entries.find((e) => e.id === "gmail");
  const microsoft = entries.find((e) => e.id === "microsoft-mail");
  const tools = useQuery(orpc.tools.list.queryOptions());
  const authorize = useMutation(orpc.tools.authorize.mutationOptions({ onSuccess: ({ url }) => window.location.assign(url) }));
  const choices = [
    ...(google
      ? [{ key: "google", catalogId: "gmail", icon: <Mail aria-hidden />, name: t("mail.google"), detail: t("mail.googleDetail"), open: () => onPick(google) }]
      : []),
    ...(microsoft
      ? [
          {
            key: "microsoft",
            catalogId: "microsoft-mail",
            icon: <Mail aria-hidden />,
            name: t("mail.microsoft"),
            detail: t("mail.microsoftDetail"),
            open: () => onPick(microsoft),
          },
        ]
      : []),
    { key: "other", catalogId: "", icon: <AtSign aria-hidden />, name: t("mail.other"), detail: t("mail.otherDetail"), open: onOther },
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
            {(tools.data ?? [])
              .filter((tool) => tool.signInMode === "each" && tool.catalogId === c.catalogId)
              .map((tool) => (
                <div key={tool.id} className="space-y-1 px-4 pb-3 text-[13px] text-muted">
                  <p>{t("own.mailEach", { tool: tool.name })}</p>
                  <Button type="button" variant="outline" size="sm" disabled={authorize.isPending} onClick={() => authorize.mutate({ id: tool.id })}>
                    {t("own.connect")}
                  </Button>
                </div>
              ))}
          </li>
        ))}
      </ul>
      <p className="text-[13px] text-muted">{t("mail.workspace")}</p>
    </div>
  );
}

const DEFAULT_PORTS = { imapPort: "993", smtpPort: "587" };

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

export function ImapForm({
  microsoft,
  onPick,
  onBack,
  onInstalled,
}: {
  microsoft?: Entry;
  onPick: (entry: Entry) => void;
  onBack: () => void;
  onInstalled: (tool: Tool) => void;
}) {
  const { t } = useTranslation("tools");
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
      const result = await install.mutateAsync({ catalogId: "imap", settings });
      if ("tool" in result) onInstalled(result.tool);
    } catch (e) {
      setError(errorMessage(e, t("catalog.installFailed")));
    }
  }

  const server = (key: ServerField) => (
    <FormField key={key} label={t(SERVER_LABELS[key])} htmlFor={`mail-${key}`}>
      <Input
        id={`mail-${key}`}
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
      <Button type="button" variant="ghost" size="sm" onClick={onBack}>
        <ArrowLeft /> {t("mail.back")}
      </Button>
      <FormField label={t("mail.address")} htmlFor="mail-address">
        <Input id="mail-address" type="email" autoComplete="email" value={address} onChange={(e) => changeAddress(e.target.value)} maxLength={320} required />
      </FormField>
      {outlook ? (
        <div className="space-y-3 rounded-xl bg-stripe px-4 py-3 text-[14px]">
          <p>{microsoft ? t("mail.outlook") : t("mail.outlookRunner")}</p>
          {microsoft && (
            <Button type="button" onClick={() => onPick(microsoft)}>
              {t("mail.useMicrosoft")}
            </Button>
          )}
        </div>
      ) : (
        <>
          <FormField label={t("mail.password")} htmlFor="mail-password">
            <Input
              id="mail-password"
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
          {error && (
            <p role="alert" className="text-[13px] text-danger">
              {error}
            </p>
          )}
          <SaveButton pending={install.isPending}>{t("mail.connect")}</SaveButton>
        </>
      )}
    </form>
  );
}
