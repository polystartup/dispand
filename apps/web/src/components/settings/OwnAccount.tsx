import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check } from "lucide-react";
import { type ReactNode, type RefObject, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useStored, useText } from "@/lib/message";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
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
export const sameServer = (a: Tool, b: Tool) =>
  a.catalogId !== null ? a.catalogId === b.catalogId : b.catalogId === null && a.url === b.url && a.transport === b.transport;

/** A client id (and secret) typed for a sign-in; null: the one entered is removed; undefined: nothing typed. */
export type TypedClient = { clientId: string; clientSecret?: string } | null | undefined;

/** Whether signing in to the tool shares an account with the workspace from then on: it asks, or says so, first. */
export const startsSharing = (tool: Tool) => tool.signInMode === "shared" && tool.oauthStatus === "authorize";

/** Whether nobody ever signed in to the shared tool: whose account it gets is asked first. */
export const neverConnected = (tool: Tool) => startsSharing(tool) && !tool.everConnected;

/** The accounts of the server `tool` calls: the shared ones, and the workspace's one private tool, which holds each person's own sign-in. */
function useAccounts(tool: Tool, onFresh: (tool: Tool) => void) {
  const list = useQuery(orpc.tools.list.queryOptions());
  // The opened tool as the page holds it, which is newer than the list's copy.
  const all = [tool, ...(list.data ?? []).filter((t) => t.id !== tool.id && sameServer(tool, t))];
  const client = useQueryClient();
  return {
    shared: all.filter((t) => t.signInMode === "shared"),
    mine: all.find((t) => t.signInMode === "private"),
    /** Reads the accounts again after one changed, the opened tool's own row included. */
    changed: async () => {
      await client.invalidateQueries({ queryKey: orpc.tools.list.key() });
      const now = client.getQueryData(orpc.tools.list.queryKey())?.find((t) => t.id === tool.id);
      if (now) onFresh(now);
    },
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

/**
 * Connect: "Private or shared?", then the sign-in, which the page leaves for. Mail and calendars start on private. `client`: the one a
 * manager typed for it, sent with the answer; `runId`: the conversation it starts from, which it comes back to.
 */
export function ConnectDialog({
  tool,
  client,
  runId,
  opener,
  onNotStarted,
  onClose,
}: {
  tool: Tool;
  client?: TypedClient;
  runId?: string | undefined;
  opener: RefObject<HTMLButtonElement | null>;
  onNotStarted?: (error: unknown) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("tools");
  const id = useId();
  const [account, setAccount] = useState<"private" | "shared">(tool.catalogId && PRIVATE_BY_DEFAULT.includes(tool.catalogId) ? "private" : "shared");
  // A tool nobody ever connected gets the shared account itself, under its name: under another, the account is a tool of its own.
  const itself = neverConnected(tool) && !tool.askToSignIn;
  const [name, setName] = useState(itself ? tool.name : "");
  const leaves = { onSuccess: ({ url }: { url: string }) => window.location.assign(url), onError: (e: unknown) => onNotStarted?.(e) };
  const connect = useMutation(orpc.tools.connect.mutationOptions(leaves));
  const authorize = useMutation(orpc.tools.authorize.mutationOptions(leaves));
  const busy = connect.isPending || authorize.isPending;
  const failed = connect.error ?? authorize.error;
  function start() {
    const shared = name.trim();
    if (account === "shared" && !shared) return;
    connect.reset();
    authorize.reset();
    const input = { id: tool.id, ...(client === undefined ? {} : { client, reviewed: tool.reviewed }), ...(runId ? { runId } : {}) };
    if (account === "private") connect.mutate({ ...input, account });
    else if (itself && shared === tool.name) authorize.mutate(input);
    else connect.mutate({ ...input, account, name: shared });
  }
  const options = [
    { key: "private", text: t("own.connectDialog.private"), hint: t("own.connectDialog.privateText") },
    { key: "shared", text: t("own.connectDialog.shared"), hint: t("own.connectDialog.sharedText") },
  ] as const;
  return (
    <AccountDialog title={t("own.connectDialog.title", { tool: tool.name })} opener={opener} onClose={onClose} busy={busy}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          start();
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
        {failed && (
          <p role="alert" className="text-[13px] text-danger">
            {errorMessage(failed, t("own.connectDialog.failed"))}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            {t("own.connectDialog.cancel")}
          </Button>
          <Button type="submit" disabled={busy}>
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
  onFresh,
}: {
  tool: Tool;
  busy: boolean;
  /** Signs in again to a shared account of the server (the person who connected it, or a manager). */
  onSignIn: (account: Tool) => void;
  /** The opened tool as the server has it once an account changed. */
  onFresh: (tool: Tool) => void;
}) {
  const { t } = useTranslation("tools");
  const id = useId();
  const accounts = useAccounts(tool, onFresh);
  const heading = useRef<HTMLHeadingElement>(null);
  const connectButton = useRef<HTMLButtonElement>(null);
  const [connecting, setConnecting] = useState(false);
  return (
    <section aria-labelledby={`${id}-title`} className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h2 ref={heading} tabIndex={-1} id={`${id}-title`} className="text-[15px] font-medium outline-none">
          {t("own.accounts")}
        </h2>
        <Button ref={connectButton} type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConnecting(true)}>
          {t("own.connectAnother")}
        </Button>
      </div>
      {connecting && <ConnectDialog tool={tool} opener={connectButton} onClose={() => setConnecting(false)} />}
      {accounts.shared.length > 0 && (
        <ul aria-labelledby={`${id}-title`} className="space-y-1">
          {accounts.shared.map((a) => (
            <SharedAccount
              key={a.id}
              account={a}
              opened={a.id === tool.id}
              busy={busy}
              onSignIn={() => onSignIn(a)}
              onChanged={async () => {
                await accounts.changed();
                // The button pressed is gone.
                heading.current?.focus();
              }}
            />
          ))}
        </ul>
      )}
      <YourAccount tool={tool} row={accounts.mine} busy={busy} onChanged={accounts.changed} />
    </section>
  );
}

/** A shared account's status in words, and what its person or a manager does with it. The `opened` tool's is signed in to above. */
function SharedAccount({
  account,
  opened,
  busy,
  onSignIn,
  onChanged,
}: {
  account: Tool;
  opened: boolean;
  busy: boolean;
  onSignIn: () => void;
  onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation("tools");
  const text = useText();
  const button = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  const fresh = neverConnected(account);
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
        {status !== "connected" && !opened && account.askToSignIn && <span className="text-[13px] text-muted">{text(account.askToSignIn)}</span>}
        {status !== "connected" && !opened && !account.askToSignIn && (
          <Button
            ref={button}
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => (startsSharing(account) ? setAsking(true) : onSignIn())}
          >
            {t(fresh ? "signIn.authorize.action" : "own.sharedAgain")}
          </Button>
        )}
        {account.connectedByMe && (
          <Button type="button" variant="outline" size="sm" disabled={disconnect.isPending} onClick={() => disconnect.mutate({ id: account.id })}>
            {t("own.disconnectShared")}
          </Button>
        )}
      </span>
      {disconnect.isError && <DisconnectFailed error={disconnect.error} />}
      {asking && fresh && <ConnectDialog tool={account} opener={button} onClose={() => setAsking(false)} />}
      {asking && !fresh && (
        <AccountDialog
          title={t("own.againDialog.title", { account: account.name })}
          description={t("own.shareDialog.body")}
          opener={button}
          onClose={() => setAsking(false)}
        >
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setAsking(false);
                onSignIn();
              }}
            >
              {t("own.sharedAgain")}
            </Button>
            <Button type="button" onClick={() => setAsking(false)}>
              {t("own.connectDialog.cancel")}
            </Button>
          </div>
        </AccountDialog>
      )}
    </li>
  );
}

function DisconnectFailed({ error }: { error: unknown }) {
  const { t } = useTranslation("tools");
  return (
    <p role="alert" className="w-full text-[13px] text-danger">
      {errorMessage(error, t("own.disconnectFailed"))}
    </p>
  );
}

/** What the person sees of their own account on a server: its state, Connect, Share, the agents allowed, and for a manager who connected. */
function YourAccount({ tool, row, busy, onChanged }: { tool: Tool; row: Tool | undefined; busy: boolean; onChanged: () => Promise<void> }) {
  const { t } = useTranslation("tools");
  const id = useId();
  const stored = useStored();
  const mine = row?.mine ?? null;
  // Only a manager can replace it: until then nobody signs in.
  const address = row?.needsAddress === true;
  const heading = useRef<HTMLHeadingElement>(null);
  const changed = async () => {
    await onChanged();
    // The button pressed is gone.
    heading.current?.focus();
  };
  const connect = useMutation(orpc.tools.connect.mutationOptions({ onSuccess: ({ url }) => window.location.assign(url) }));
  const disconnect = useMutation(orpc.tools.disconnectMine.mutationOptions());
  const status = connect.isPending ? "connecting" : mine?.status === "connected" || mine?.status === "reauthorize" ? mine.status : "none";
  const signedIn = status === "connected" || status === "reauthorize";
  const shareButton = useRef<HTMLButtonElement>(null);
  const [sharing, setSharing] = useState(false);
  return (
    <div role="group" aria-labelledby={`${id}-title`} className="space-y-3">
      <h3 ref={heading} tabIndex={-1} id={`${id}-title`} className="text-[14px] font-medium outline-none">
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
      {disconnect.isError && <DisconnectFailed error={disconnect.error} />}
      {!address && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={busy || connect.isPending} onClick={() => connect.mutate({ id: tool.id, account: "private" })}>
            {t(status === "reauthorize" || mine?.error ? "own.again" : "own.connect")}
          </Button>
          {signedIn && row && (
            <Button
              type="button"
              variant="outline"
              disabled={disconnect.isPending}
              onClick={() => disconnect.mutate({ id: row.id }, { onSuccess: () => void changed() })}
            >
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
      {sharing && row && <ShareDialog tool={row} opener={shareButton} onClose={() => setSharing(false)} onShared={() => void changed()} />}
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
      title={t("own.shareDialog.title", { tool: tool.serverName })}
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
          {errorMessage(share.error, t("own.shareDialog.failed"))}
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

/** The agents that use the person's account, allowed or by one of their polls, each with a Remove that names it. Removing is announced. */
function AgentsAllowed({ row }: { row: Tool }) {
  const { t } = useTranslation("tools");
  const id = useId();
  const client = useQueryClient();
  const heading = useRef<HTMLHeadingElement>(null);
  const agents = useQuery(orpc.tools.allowedAgents.queryOptions({ input: { id: row.id } }));
  const remove = useMutation(
    orpc.tools.removeAllowedAgent.mutationOptions({ onSuccess: () => client.invalidateQueries({ queryKey: orpc.tools.allowedAgents.key() }) }),
  );
  const [said, setSaid] = useState("");
  // What their last sign-in again did, while it works; that it ended what they allowed, until they allow an agent again.
  const renewed = row.mine?.status === "connected" ? row.mine.renewed : undefined;
  const ended = renewed === "ended";
  const gone = ({ id: agentId, name }: { id: string; name: string }) =>
    remove.mutate(
      { id: row.id, agentId },
      {
        onSuccess: () => {
          setSaid(t("own.agents.removed", { agent: name }));
          heading.current?.focus();
        },
      },
    );
  return (
    <div className="space-y-1">
      <h4 ref={heading} tabIndex={-1} id={`${id}-title`} className="text-[13px] font-medium text-muted outline-none">
        {t("own.agents.title")}
      </h4>
      {agents.isError && !agents.data && (
        <p role="alert" className="text-[13px] text-danger">
          {t("own.agents.loadFailed")}
        </p>
      )}
      {renewed === "kept" && <p className="text-[13px] text-muted">{t("own.agents.kept")}</p>}
      {agents.data?.length === 0 && (
        <p className={`text-[13px] ${ended ? "text-muted" : "text-faint"}`}>{t(ended ? "own.agents.ended" : "own.agents.empty")}</p>
      )}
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
                  onClick={() => gone(a)}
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

/** Names only, in two lines: connected and not yet. Past a few names, one row and "Show all". */
function WhoConnected({ people }: { people: NonNullable<Tool["people"]> }) {
  const { t } = useTranslation("tools");
  const id = useId();
  const { list } = useFormat();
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
          <p key={g.key}>{t(`own.${g.key}`, { names: list(g.names) })}</p>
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
