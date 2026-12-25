import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check } from "lucide-react";
import { type ReactNode, type RefObject, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useStored } from "@/lib/message";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { FormField } from "./parts.tsx";
import type { Tool } from "./ToolSheet.tsx";

/** Why a tools procedure refused, when it says; else `fallback` (as `errorMessage` of the tool's page, which imports this file). */
const errorMessage = (e: unknown, fallback: string) => refusal(e, fallback, ["BAD_REQUEST", "CONFLICT", "FORBIDDEN"]);

/** Past this many names, the managers' line shows one row and "Show all". */
const FEW = 8;

/** The catalog's mail and calendar entries are connected as private accounts unless the person says otherwise. */
const PRIVATE_BY_DEFAULT = ["gmail", "microsoft-mail", "microsoft-calendar"];

/** Whether two tools call the same server: of one catalog entry, or at one address. */
const sameServer = (a: Tool, b: Tool) =>
  a.catalogId !== null ? a.catalogId === b.catalogId : b.catalogId === null && a.url === b.url && a.transport === b.transport;

/** The accounts of the server `tool` calls: the shared ones, and the workspace's one private tool, which holds each person's own sign-in. */
function useAccounts(tool: Tool) {
  const list = useQuery(orpc.tools.list.queryOptions());
  // The opened tool as the page holds it, which is newer than the list's copy.
  const all = [tool, ...(list.data ?? []).filter((t) => t.id !== tool.id && sameServer(tool, t))];
  const client = useQueryClient();
  return {
    shared: all.filter((t) => t.signInMode === "shared"),
    mine: all.find((t) => t.signInMode === "private"),
    changed: () => client.invalidateQueries({ queryKey: orpc.tools.list.key() }),
  };
}

/** A dialog as the others here: focus goes to the title, and the safe button closes it and returns focus to `opener`. */
function AccountDialog({
  title,
  description,
  opener,
  onClose,
  busy,
  children,
}: {
  title: string;
  description?: string;
  opener: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  busy?: boolean;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    // Kept open while a request is under way, so what it answers is shown here.
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        {...(description ? {} : { "aria-describedby": undefined })}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          heading.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          opener.current?.focus();
        }}
      >
        <DialogTitle ref={heading} tabIndex={-1} className="outline-none">
          {title}
        </DialogTitle>
        {description && <DialogDescription>{description}</DialogDescription>}
        {children}
      </DialogContent>
    </Dialog>
  );
}

/** Connect: "Private or shared?", then the sign-in, which the page leaves for. Mail and calendars start on private. */
export function ConnectDialog({ tool, opener, onClose }: { tool: Tool; opener: RefObject<HTMLButtonElement | null>; onClose: () => void }) {
  const { t } = useTranslation("tools");
  const id = useId();
  const [account, setAccount] = useState<"private" | "shared">(tool.catalogId && PRIVATE_BY_DEFAULT.includes(tool.catalogId) ? "private" : "shared");
  // The account a manager began and never connected is the one named after the tool.
  const [name, setName] = useState(tool.signInMode === "shared" && tool.oauthStatus === "authorize" ? tool.name : "");
  const connect = useMutation(orpc.tools.connect.mutationOptions({ onSuccess: ({ url }) => window.location.assign(url) }));
  const options = [
    { key: "private", text: t("own.connectDialog.private"), hint: t("own.connectDialog.privateText") },
    { key: "shared", text: t("own.connectDialog.shared"), hint: t("own.connectDialog.sharedText") },
  ] as const;
  return (
    <AccountDialog title={t("own.connectDialog.title", { tool: tool.name })} opener={opener} onClose={onClose} busy={connect.isPending}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (account === "shared" && !name.trim()) return;
          connect.mutate(account === "private" ? { id: tool.id, account } : { id: tool.id, account, name: name.trim() });
        }}
      >
        <fieldset className="space-y-1">
          <legend className="mb-1.5 text-[14px] font-medium">{t("own.connectDialog.question")}</legend>
          {options.map((o) => (
            <label key={o.key} className="flex min-h-11 items-start gap-3 py-1.5 text-[14px]">
              <input
                type="radio"
                name={`${id}-account`}
                value={o.key}
                checked={account === o.key}
                onChange={() => setAccount(o.key)}
                aria-describedby={`${id}-${o.key}`}
                className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
              />
              <span>
                {o.text}
                <span id={`${id}-${o.key}`} className="block text-[12px] text-faint">
                  {o.hint}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
        {account === "shared" && (
          <FormField label={t("own.connectDialog.name")} htmlFor={`${id}-name`}>
            <Input id={`${id}-name`} value={name} maxLength={100} required autoComplete="off" onChange={(e) => setName(e.target.value)} />
          </FormField>
        )}
        {connect.isError && (
          <p role="alert" className="text-[13px] text-danger">
            {errorMessage(connect.error, t("own.connectDialog.failed"))}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={connect.isPending} onClick={onClose}>
            {t("own.connectDialog.cancel")}
          </Button>
          <Button type="submit" disabled={connect.isPending}>
            {t("own.connectDialog.go")}
          </Button>
        </div>
      </form>
    </AccountDialog>
  );
}

/** The accounts of a tool's server: the shared ones by name, then the person's own, with what a manager adds to it. */
export function Accounts({
  tool,
  busy,
  onSignIn,
}: {
  tool: Tool;
  busy: boolean;
  /** Signs in again to a shared account of the server (the person who connected it, or a manager). */
  onSignIn: (account: Tool) => void;
}) {
  const { t } = useTranslation("tools");
  const id = useId();
  const accounts = useAccounts(tool);
  const connectButton = useRef<HTMLButtonElement>(null);
  const [connecting, setConnecting] = useState(false);
  const others = accounts.shared.filter((a) => a.id !== tool.id);
  return (
    <section aria-labelledby={`${id}-title`} className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h2 id={`${id}-title`} className="text-[15px] font-medium">
          {t("own.accounts")}
        </h2>
        <Button ref={connectButton} type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConnecting(true)}>
          {t("own.connectAnother")}
        </Button>
      </div>
      {connecting && <ConnectDialog tool={tool} opener={connectButton} onClose={() => setConnecting(false)} />}
      {others.length > 0 && (
        <ul aria-labelledby={`${id}-title`} className="space-y-1">
          {others.map((a) => (
            <SharedAccount key={a.id} account={a} busy={busy} onSignIn={() => onSignIn(a)} onChanged={() => void accounts.changed()} />
          ))}
        </ul>
      )}
      <YourAccount tool={tool} row={accounts.mine} busy={busy} onChanged={() => void accounts.changed()} />
    </section>
  );
}

/** A shared account's status in words, and what its person or a manager does with it. */
function SharedAccount({ account, busy, onSignIn, onChanged }: { account: Tool; busy: boolean; onSignIn: () => void; onChanged: () => void }) {
  const { t } = useTranslation("tools");
  const status = account.oauthStatus ?? "authorize";
  const disconnect = useMutation(orpc.tools.disconnectMine.mutationOptions({ onSuccess: onChanged }));
  return (
    <li className="flex min-h-11 flex-wrap items-center justify-between gap-2 text-[14px]">
      <span className="min-w-0">
        <span className="font-medium">{account.name}</span>{" "}
        <span className={`text-[13px] ${status === "reauthorize" ? "text-danger" : "text-muted"}`}>
          {t(`own.status.${status === "authorize" ? "none" : status}`)}
        </span>
      </span>
      <span className="flex flex-wrap gap-2">
        {status !== "connected" && (
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onSignIn}>
            {t("own.sharedAgain")}
          </Button>
        )}
        {account.connectedByMe && (
          <Button type="button" variant="outline" size="sm" disabled={disconnect.isPending} onClick={() => disconnect.mutate({ id: account.id })}>
            {t("own.disconnectShared")}
          </Button>
        )}
      </span>
    </li>
  );
}

/** What the person sees of their own account on a server: its state, Connect, Share, the agents allowed, and for a manager who connected. */
function YourAccount({ tool, row, busy, onChanged }: { tool: Tool; row: Tool | undefined; busy: boolean; onChanged: () => void }) {
  const { t } = useTranslation("tools");
  const id = useId();
  const stored = useStored();
  const mine = row?.mine ?? null;
  // The private tool's own `reauthorize`, with no sign-in of the person's that stopped, is its address to replace: only a manager can.
  const address = row?.oauthStatus === "reauthorize" && mine?.status !== "reauthorize";
  const connect = useMutation(orpc.tools.connect.mutationOptions({ onSuccess: ({ url }) => window.location.assign(url) }));
  const disconnect = useMutation(orpc.tools.disconnectMine.mutationOptions({ onSuccess: onChanged }));
  const status = connect.isPending ? "connecting" : mine?.status === "connected" || mine?.status === "reauthorize" ? mine.status : "none";
  const signedIn = status === "connected" || status === "reauthorize";
  const shareButton = useRef<HTMLButtonElement>(null);
  const [sharing, setSharing] = useState(false);
  return (
    <div role="group" aria-labelledby={`${id}-title`} className="space-y-3">
      <h3 id={`${id}-title`} className="text-[14px] font-medium">
        {t("own.title")}
      </h3>
      <div role="status" aria-live="polite" className="space-y-1">
        <p className={`flex items-center gap-1.5 text-[13px] ${status === "reauthorize" ? "text-danger" : "text-muted"}`}>
          {status === "reauthorize" && <AlertTriangle aria-hidden className="size-4 shrink-0" />}
          {status === "connected" && <Check aria-hidden className="size-4 shrink-0" />}
          {t(`own.status.${status}`)}
        </p>
        {address && <p className="text-[13px] text-muted">{t("own.newAddress")}</p>}
        {/* Why the person's own sign-in failed: it only comes in their own `mine`. */}
        {mine?.error && <p className="text-[13px] text-danger">{stored(mine.error)}</p>}
      </div>
      {connect.isError && (
        <p role="alert" className="text-[13px] text-danger">
          {errorMessage(connect.error, t("own.connectDialog.failed"))}
        </p>
      )}
      {!address && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={busy || connect.isPending} onClick={() => connect.mutate({ id: tool.id, account: "private" })}>
            {t(status === "reauthorize" || mine?.error ? "own.again" : "own.connect")}
          </Button>
          {signedIn && row && (
            <Button type="button" variant="outline" disabled={disconnect.isPending} onClick={() => disconnect.mutate({ id: row.id })}>
              {t("own.disconnect")}
            </Button>
          )}
          {status === "connected" && (
            <Button ref={shareButton} type="button" variant="outline" onClick={() => setSharing(true)}>
              {t("own.share")}
            </Button>
          )}
        </div>
      )}
      {sharing && row && <ShareDialog tool={row} opener={shareButton} onClose={() => setSharing(false)} onShared={onChanged} />}
      {row && signedIn && <AgentsAllowed row={row} />}
      {row?.people && <WhoConnected people={row.people} />}
    </div>
  );
}

/** "Share this account": its sentence, then the name it takes among the shared accounts. Failed, it says so inside and may be tried again. */
function ShareDialog({
  tool,
  opener,
  onClose,
  onShared,
}: {
  tool: Tool;
  opener: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onShared: () => void;
}) {
  const { t } = useTranslation("tools");
  const id = useId();
  const [name, setName] = useState("");
  const share = useMutation(
    orpc.tools.shareMine.mutationOptions({
      onSuccess: () => {
        onShared();
        onClose();
      },
    }),
  );
  return (
    <AccountDialog
      title={t("own.shareDialog.title", { tool: tool.name })}
      description={t("own.shareDialog.body")}
      opener={opener}
      onClose={onClose}
      busy={share.isPending}
    >
      <FormField label={t("own.connectDialog.name")} htmlFor={`${id}-name`}>
        <Input id={`${id}-name`} value={name} maxLength={100} autoComplete="off" onChange={(e) => setName(e.target.value)} />
      </FormField>
      {share.isError && (
        <p role="alert" className="text-[13px] text-danger">
          {t("own.shareDialog.failed")}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" disabled={share.isPending || !name.trim()} onClick={() => share.mutate({ id: tool.id, name: name.trim() })}>
          {t("own.shareDialog.confirm")}
        </Button>
        <Button type="button" disabled={share.isPending} onClick={onClose}>
          {t("own.shareDialog.keep")}
        </Button>
      </div>
    </AccountDialog>
  );
}

/** The agents the person allowed on their account, each with a Remove that names it. Removing is announced. */
function AgentsAllowed({ row }: { row: Tool }) {
  const { t } = useTranslation("tools");
  const id = useId();
  const client = useQueryClient();
  const agents = useQuery(orpc.tools.allowedAgents.queryOptions({ input: { id: row.id } }));
  const remove = useMutation(
    orpc.tools.removeAllowedAgent.mutationOptions({ onSuccess: () => client.invalidateQueries({ queryKey: orpc.tools.allowedAgents.key() }) }),
  );
  const [said, setSaid] = useState("");
  const gone = (name: string) =>
    remove.mutate(
      { id: row.id, agentId: agents.data!.find((a) => a.name === name)!.id },
      { onSuccess: () => setSaid(t("own.agents.removed", { agent: name })) },
    );
  return (
    <div className="space-y-1">
      <h4 id={`${id}-title`} className="text-[13px] font-medium text-muted">
        {t("own.agents.title")}
      </h4>
      {agents.data?.length === 0 && <p className="text-[13px] text-faint">{t("own.agents.empty")}</p>}
      {agents.data && agents.data.length > 0 && (
        <ul aria-labelledby={`${id}-title`} className="space-y-0.5">
          {agents.data.map((a) => {
            const removing = remove.isPending && remove.variables?.agentId === a.id;
            return (
              <li key={a.id} aria-busy={removing} className="flex min-h-11 items-center justify-between gap-2 text-[14px]">
                <span className="min-w-0 truncate">{a.name}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t("own.agents.removeNamed", { agent: a.name })}
                  disabled={remove.isPending}
                  onClick={() => gone(a.name)}
                >
                  {t("own.agents.remove")}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <p role="status" aria-live="polite" className="text-[13px] text-muted">
        {said}
      </p>
      {remove.isError && (
        <p role="alert" className="text-[13px] text-danger">
          {t("own.agents.failed", { agent: agents.data?.find((a) => a.id === remove.variables?.agentId)?.name ?? "" })}
        </p>
      )}
    </div>
  );
}

/** Names only, in two lists: connected and not yet. Past a few names, one row and "Show all". */
function WhoConnected({ people }: { people: NonNullable<Tool["people"]> }) {
  const { t } = useTranslation("tools");
  const id = useId();
  const [all, setAll] = useState(false);
  const many = people.length > FEW;
  const groups = [
    { key: "connectedNames" as const, names: people.filter((p) => p.connected).map((p) => p.name) },
    { key: "notYetNames" as const, names: people.filter((p) => !p.connected).map((p) => p.name) },
  ].filter((g) => g.names.length > 0);
  return (
    <div className="space-y-1">
      <h4 id={`${id}-title`} className="text-[13px] font-medium text-muted">
        {t("own.peopleTitle")}
      </h4>
      <div id={`${id}-names`} className={`flex flex-wrap gap-x-3 text-[13px] ${many && !all ? "max-h-6 overflow-hidden" : ""}`}>
        {groups.map((g) => (
          <div key={g.key} className="flex flex-wrap gap-x-1">
            <span id={`${id}-${g.key}`}>{t(`own.${g.key}`)}</span>
            <ul aria-labelledby={`${id}-${g.key}`} className="flex flex-wrap gap-x-1">
              {g.names.map((name, i) => (
                <li key={`${name}-${i}`}>
                  {name}
                  {i < g.names.length - 1 && <span aria-hidden>,</span>}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      {many && (
        <Button type="button" variant="ghost" size="sm" aria-expanded={all} aria-controls={`${id}-names`} onClick={() => setAll(!all)}>
          {t(all ? "own.showLess" : "own.showAll")}
        </Button>
      )}
    </div>
  );
}

/** A manager's Refresh on a tool of private accounts lists the actions with their own account for everyone: it asks first. */
export function RefreshDialog({ opener, onConfirm, onClose }: { opener: RefObject<HTMLButtonElement | null>; onConfirm: () => void; onClose: () => void }) {
  const { t } = useTranslation("tools");
  return (
    <AccountDialog title={t("own.refresh.title")} description={t("own.refresh.body")} opener={opener} onClose={onClose}>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            onClose();
            onConfirm();
          }}
        >
          {t("own.refresh.confirm")}
        </Button>
        <Button type="button" onClick={onClose}>
          {t("own.refresh.keep")}
        </Button>
      </div>
    </AccountDialog>
  );
}
