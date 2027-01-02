import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useFormat } from "../../lib/format.ts";
import { Plus, RefreshCw, X } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { api } from "../../lib/api.ts";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { FormField } from "./parts.tsx";
import { PollableActions } from "./PollableActions.tsx";
import { CatalogSettings } from "./CatalogSettings.tsx";
import { OwnMailbox } from "./MailConnect.tsx";
import { ToolSignIn } from "./ToolSignIn.tsx";
import { Accounts, ConnectDialog, neverConnected, RefreshDialog, type TypedClient } from "./OwnAccount.tsx";
import { Overridden } from "./Overridden.tsx";
import { StemMarks } from "./StemMarks.tsx";
import { useStored, useText } from "@/lib/message";
import { useCan } from "../../lib/can.ts";
import { ItemAccess } from "../access/ItemAccess.tsx";

export type Tool = Awaited<ReturnType<typeof api.tools.list>>[number];
type Action = Tool["actions"][number];

export const transportLabels = { "streamable-http": "Streamable HTTP", sse: "SSE" } as const;
const SIGN_INS = ["headers", "oauth"] as const;

/** A header row: a stored one (`stored`) shows "Set" until it is replaced or removed. */
type HeaderRow = { key: number; name: string; value: string; stored: boolean; removed: boolean };

type Props = {
  /** The tool being edited; absent when adding one. */
  tool?: Tool;
  onClose: () => void;
  onSaved: (tool: Tool) => void;
};

/** Why a tools procedure refused, when it says; else `fallback`. */
export const errorMessage = (e: unknown, fallback: string) => refusal(e, fallback, ["BAD_REQUEST", "CONFLICT", "FORBIDDEN"]);

/**
 * Only what the person changed since the sheet opened (`opened`): someone else may have changed the rest. What touches
 * the address or the sign-in goes with the tool as it was then (`reviewed`): refused if either changed since.
 */
function changedFrom(
  opened: Tool,
  {
    name,
    url,
    transport,
    headers,
    auth,
  }: { name: string; url: string; transport: keyof typeof transportLabels; headers: Record<string, string>; auth: (typeof SIGN_INS)[number] },
) {
  const moved = url !== opened.url || transport !== opened.transport;
  const signedInOtherwise = (auth === "oauth") !== (opened.auth === "oauth");
  return {
    ...(name !== opened.name ? { name } : {}),
    ...(moved ? { url, transport } : {}),
    headers,
    ...(signedInOtherwise ? { auth } : {}),
    ...(moved || signedInOtherwise || Object.keys(headers).length > 0 ? { reviewed: opened.reviewed } : {}),
  };
}

const origin = (value: string) => {
  try {
    return new URL(value).origin;
  } catch {
    return "";
  }
};

/** A plugin's tool: the fields its owner changed, each with the way back to the plugin's value. `onTaken`: `field` took it, on the tool just read again. */
function PluginFields({ tool, plugin, onTaken }: { tool: Tool; plugin: string; onTaken: (field: string, saved?: Tool) => void }) {
  const { t } = useTranslation("tools");
  const labels = t("sheet.field", { returnObjects: true });
  const queryClient = useQueryClient();
  const taken = (field: string) =>
    onTaken(
      field,
      queryClient.getQueryData(orpc.tools.list.queryKey())?.find((row) => row.id === tool.id),
    );
  const reset = useMutation(orpc.plugins.resetOverride.mutationOptions({ onSuccess: (_done, { field }) => taken(field) }));
  return (
    <>
      <Overridden
        plugin={plugin}
        overridden={tool.overridden}
        labels={labels}
        busy={reset.isPending}
        onReset={(field) => reset.mutate({ kind: "tool", id: tool.id, field, reviewed: tool.reviewed })}
      />
      <StemMarks kind="tool" id={tool.id} labels={labels} onTaken={taken} />
      {reset.error && (
        <p role="alert" className="text-[13px] text-danger">
          {errorMessage(reset.error, t("sheet.resetFailed"))}
        </p>
      )}
    </>
  );
}

/** "Add MCP server", or the editor of a tool with its actions. Mount it only while open. */
/** Waiting for its first sign-in (the server asked for one when it was added, or the owner chose it): what to do, and the way back. */
const hintKey = (tool: Tool | undefined) =>
  tool?.auth === "oauth" && tool.oauthStatus === "authorize" && !tool.catalogId ? "sheet.signInFound" : "sheet.oauthHint";

export function ToolSheet({ tool, onClose, onSaved }: Props) {
  const { t } = useTranslation("tools");
  const [name, setName] = useState(tool?.name ?? "");
  const [url, setUrl] = useState(tool?.url ?? "");
  const [transport, setTransport] = useState<keyof typeof transportLabels>(tool?.transport ?? "streamable-http");
  const [signIn, setSignIn] = useState<(typeof SIGN_INS)[number]>(tool?.auth === "oauth" ? "oauth" : "headers");
  const [headers, setHeaders] = useState<HeaderRow[]>(tool?.headerNames.map((n, i) => ({ key: i, name: n, value: "", stored: true, removed: false })) ?? []);
  const [nextKey, setNextKey] = useState(headers.length);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState(tool);
  const [opened, setOpened] = useState(tool);
  const [askClient, setAskClient] = useState(false);
  const setsUpTools = useCan("tools");
  const accounts = current?.signInMode === "private";

  const create = useMutation(orpc.tools.create.mutationOptions());
  const update = useMutation(orpc.tools.update.mutationOptions());
  const refresh = useMutation(orpc.tools.refresh.mutationOptions());
  const del = useMutation(orpc.tools.delete.mutationOptions());
  /** `field` went back to its plugin's value: the sheet takes it from the tool as it is now, and keeps the rest of what is typed. */
  function takePlugins(field: string, saved?: Tool) {
    if (!saved) return onClose();
    setCurrent(saved);
    if (field === "name") {
      setName(saved.name);
      setOpened((was) => was && { ...was, name: saved.name });
      return;
    }
    if (field === "url") setUrl(saved.url ?? "");
    else setTransport(saved.transport ?? "streamable-http");
    setOpened((was) => was && { ...was, url: saved.url, transport: saved.transport, reviewed: saved.reviewed });
    // Another address drops the headers saved for the one before; a new value typed for one stays, as a new header.
    setHeaders((rows) =>
      rows.flatMap((row) => {
        if (!row.stored || saved.headerNames.includes(row.name)) return [row];
        return row.value.trim() && !row.removed ? [{ ...row, stored: false }] : [];
      }),
    );
  }
  const authorize = useMutation(orpc.tools.authorize.mutationOptions());
  const actionEnabled = useMutation(
    orpc.tools.setActionEnabled.mutationOptions({
      onSuccess: (saved) => setCurrent(saved),
      onError: (e) => setError(errorMessage(e, t("sheet.actionFailed"))),
    }),
  );
  const settingsSaved = (saved: Tool) => {
    setCurrent(saved);
    onSaved(saved);
  };
  const busy = actionEnabled.isPending || create.isPending || update.isPending || del.isPending || refresh.isPending || authorize.isPending;

  // Saved headers are for the server they were entered for: another origin or transport starts without them.
  const elsewhere = current?.kind === "http" && (origin(url.trim()) !== origin(current.url ?? "") || transport !== current.transport);
  const unsavedTarget = current?.kind === "http" && (url.trim() !== (current.url ?? "") || transport !== current.transport);
  const setRow = (key: number, patch: Partial<HeaderRow>) => setHeaders((rows) => rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  async function save() {
    setError(null);
    const sent: Record<string, string> = {};
    const oauth = signIn === "oauth";
    // An OAuth tool sends no header: the server refuses them.
    for (const row of oauth ? [] : headers) {
      const n = row.name.trim();
      if (!n) continue;
      if (row.removed) sent[n] = "";
      else if (row.value.trim() || !row.stored) sent[n] = row.value.trim();
    }
    try {
      const form = { name, url: url.trim(), transport, headers: sent, auth: signIn };
      onSaved(opened ? await update.mutateAsync({ id: opened.id, ...changedFrom(opened, form) }) : await create.mutateAsync(form));
    } catch (e) {
      setError(errorMessage(e, t("sheet.saveFailed")));
    }
  }

  async function reload() {
    if (!current) return;
    setError(null);
    try {
      setCurrent(await refresh.mutateAsync({ id: current.id }));
    } catch (e) {
      setError(errorMessage(e, t("sheet.refreshFailed")));
    }
  }

  /** Connect or Re-authorize: the page leaves for the server's sign-in, which comes back to the tool. */
  async function connect(client?: TypedClient, id = current?.id) {
    if (!current || !id || unsavedTarget) return;
    setError(null);
    try {
      const { url: to } = await authorize.mutateAsync({ id, ...(client !== undefined ? { client, reviewed: current.reviewed } : {}) });
      window.location.assign(to);
    } catch (e) {
      setError(errorMessage(e, t("sheet.connectFailed")));
      notStarted(e, client);
    }
  }

  /** A sign-in that couldn't start, here or from the "Private or shared?" dialog, which says why itself. */
  function notStarted(e: unknown, client: TypedClient) {
    // The server's authorization server wants a client id it gave the owner: its fields open.
    const { key = "", reviewed } = (e as { data?: { key?: string; reviewed?: string } }).data ?? {};
    if (["tools.fail.needsClient", "tools.fail.otherAuthServer"].includes(key)) setAskClient(true);
    if (!current || !reviewed) return;
    // The client was saved, which ended the last sign-in, before the new one failed: what this page sends next goes with its own write.
    setCurrent({ ...current, oauthStatus: "authorize", reviewed, enteredClientId: client?.clientId ?? null });
    if (opened?.reviewed === current.reviewed) setOpened({ ...opened, reviewed });
  }

  async function remove() {
    if (!current) return;
    setError(null);
    try {
      await del.mutateAsync({ id: current.id });
      onClose();
    } catch (e) {
      // CONFLICT names the agent or skill that holds the tool.
      setError(errorMessage(e, t("sheet.deleteFailed")));
    }
  }

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-lg">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">{current ? current.name : t("sheet.addMcp")}</SheetTitle>
          <SheetDescription>{t("sheet.description")}</SheetDescription>
        </SheetHeader>
        <div className="space-y-8 px-6 pb-6">
          {/* Who may use its shared account: never one of private accounts (each person's own sign-in) or a plugin's. */}
          {current && !accounts && !current.plugin && <ItemAccess item={{ kind: "account", id: current.id }} />}
          {current?.plugin && <PluginFields tool={current} plugin={current.plugin.name} onTaken={takePlugins} />}
          <form
            className="space-y-5"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <FormField label={t("sheet.name")} htmlFor="tool-name">
              {/* eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the sheet just opened */}
              <Input id="tool-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required autoFocus={!current} />
            </FormField>
            <FormField label={t("sheet.url")} htmlFor="tool-url" hint={current?.urlSet && url === current.url ? t("sheet.urlSecret") : t("sheet.urlHint")}>
              <Input
                id="tool-url"
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                maxLength={2000}
                required
                placeholder={t("sheet.urlPlaceholder")}
              />
            </FormField>
            <FormField label={t("sheet.transport")} htmlFor="tool-transport">
              <Select value={transport} onValueChange={(v) => setTransport(v as keyof typeof transportLabels)}>
                <SelectTrigger id="tool-transport" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(transportLabels).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>

            <FormField label={t("sheet.signIn")} htmlFor="tool-sign-in-kind" hint={signIn === "oauth" ? t(hintKey(current)) : undefined}>
              <Select value={signIn} onValueChange={(v) => setSignIn(v as (typeof SIGN_INS)[number])}>
                <SelectTrigger id="tool-sign-in-kind" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SIGN_INS.map((value) => (
                    <SelectItem key={value} value={value}>
                      {t(`sheet.signInKind.${value}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>

            {signIn === "headers" && (
              <fieldset className="space-y-2">
                <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("sheet.headers")}</legend>
                {elsewhere && headers.some((r) => r.stored && !r.removed) && (
                  <p role="status" className="rounded-lg bg-hover px-3 py-2 text-[13px] text-muted">
                    {t("sheet.elsewhere")}
                  </p>
                )}
                {headers
                  .filter((r) => !r.removed)
                  .map((row) => (
                    <div key={row.key} className="flex items-center gap-2">
                      <Input
                        aria-label={t("sheet.headerName")}
                        value={row.name}
                        onChange={(e) => setRow(row.key, { name: e.target.value })}
                        disabled={row.stored}
                        placeholder={t("sheet.headerPlaceholder")}
                        maxLength={100}
                        className="w-2/5"
                      />
                      <Input
                        aria-label={t("sheet.headerValue", { name: row.name || t("sheet.theHeader") })}
                        type="password"
                        autoComplete="off"
                        value={row.value}
                        onChange={(e) => setRow(row.key, { value: e.target.value })}
                        placeholder={row.stored ? (elsewhere ? t("sheet.notKept") : t("sheet.setKeep")) : t("sheet.valuePlaceholder")}
                        maxLength={4000}
                        required={!row.stored}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={t("sheet.removeHeader", { name: row.name || t("sheet.header") })}
                        onClick={() => (row.stored ? setRow(row.key, { removed: true }) : setHeaders((rows) => rows.filter((r) => r.key !== row.key)))}
                      >
                        <X />
                      </Button>
                    </div>
                  ))}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={headers.filter((r) => !r.removed).length >= 20}
                  onClick={() => {
                    setHeaders((rows) => [...rows, { key: nextKey, name: "", value: "", stored: false, removed: false }]);
                    setNextKey((k) => k + 1);
                  }}
                >
                  <Plus /> {t("sheet.addHeader")}
                </Button>
                <p className="text-[12px] text-faint">{t("sheet.encrypted")}</p>
              </fieldset>
            )}

            {error && (
              <p role="alert" className="text-[13px] text-danger">
                {error}
              </p>
            )}
            <div className="flex items-center gap-2 pt-1">
              <SaveButton pending={busy} disabled={busy || !name.trim() || !url.trim()}>
                {current ? t("sheet.save") : t("sheet.addServer")}
              </SaveButton>
              <Button type="button" variant="ghost" onClick={onClose}>
                {current ? t("sheet.close") : t("sheet.cancel")}
              </Button>
              {current && !current.plugin && (
                <Button type="button" variant="ghost" className="ml-auto text-danger" disabled={busy} onClick={() => void remove()}>
                  {t("sheet.delete")}
                </Button>
              )}
            </div>
          </form>

          {current?.auth === "oauth" && signIn === "oauth" && (
            <SignInSection
              tool={current}
              unsavedTarget={!!unsavedTarget}
              busy={busy}
              askClient={askClient}
              onConnect={(client) => void connect(client)}
              onSignInTo={(account) => void connect(undefined, account.id)}
              onNotStarted={notStarted}
              onFresh={setCurrent}
            />
          )}

          {current?.catalogId &&
            current.auth !== "oauth" &&
            (current.signInMode === "private" ? (
              <OwnMailbox tool={current} onSaved={settingsSaved} />
            ) : (
              !unsavedTarget && <CatalogSettings tool={current} onSaved={settingsSaved} />
            ))}

          {current && (
            <ToolActions
              tool={current}
              busy={busy}
              onReload={() => void reload()}
              askFirst={accounts && setsUpTools}
              note={refresh.isSuccess && accounts && !refresh.data.storedFromMine ? t("own.refresh.works") : null} // a Refresh that stored nothing only checked their own account
              onToggle={(action, enabled) => actionEnabled.mutate({ toolId: current.id, action, enabled })}
            />
          )}
          {current && <PollableActions toolId={current.id} />}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/**
 * An OAuth tool's sign-in. A shared account signs in as its own tool does, and one never connected asks "Private or shared?"
 * first; a manager still enters the client. Below, the accounts of its server: the shared ones, and the person's own.
 */
function SignInSection({
  tool,
  unsavedTarget,
  busy,
  askClient,
  onConnect,
  onSignInTo,
  onNotStarted,
  onFresh,
}: {
  tool: Tool;
  unsavedTarget: boolean;
  busy: boolean;
  askClient: boolean;
  onConnect: (client?: TypedClient) => void;
  onSignInTo: (account: Tool) => void;
  onNotStarted: (error: unknown, client: TypedClient) => void;
  /** The tool as the server has it once one of its accounts changed. */
  onFresh: (tool: Tool) => void;
}) {
  const { t } = useTranslation("tools");
  const text = useText();
  const manages = useCan("tools");
  const asking = useRef<HTMLButtonElement>(null);
  // The question asked before a first sign-in, with the client typed for it, if any.
  const [connecting, setConnecting] = useState<{ client: TypedClient } | null>(null);
  if (!tool.oauthStatus) return null;
  // A sign-in is for the saved server: an address or transport not saved yet would get it (and the client entered for it).
  if (unsavedTarget)
    return (
      <p role="status" className="text-[13px] text-muted">
        {t("sheet.saveAddress")}
      </p>
    );
  const fresh = neverConnected(tool);
  // One disconnected is shared again as it is signed in to: said before.
  const again = tool.signInMode === "shared" && tool.oauthStatus === "authorize" && !fresh && !tool.askToSignIn;
  const onlyClient = tool.signInMode === "private";
  return (
    <>
      {(tool.signInMode === "shared" || manages) && (
        <div className="space-y-2">
          {again && <p className="text-[13px] text-muted">{t("own.shareDialog.body")}</p>}
          <ToolSignIn
            key={tool.reviewed}
            clientOnly={onlyClient}
            status={tool.oauthStatus}
            clientId={tool.enteredClientId}
            providedClient={tool.providedClient}
            catalogId={tool.catalogId}
            busy={busy}
            askClient={askClient}
            ask={tool.askToSignIn && text(tool.askToSignIn)}
            // Never connected: the person says whose account it is first, before a client they typed is sent.
            onConnect={(client) => (fresh ? setConnecting({ client }) : onConnect(client))}
            opener={asking}
          />
          {connecting && (
            <ConnectDialog
              tool={tool}
              client={connecting.client}
              opener={asking}
              onNotStarted={(e) => onNotStarted(e, connecting.client)}
              onClose={() => setConnecting(null)}
            />
          )}
        </div>
      )}
      <Accounts tool={tool} busy={busy} onSignIn={onSignInTo} onFresh={onFresh} />
    </>
  );
}

/** A saved tool's actions, each with its switch, and the button that reads them from the server again. */
export function ToolActions({
  tool,
  busy,
  onReload,
  askFirst,
  note,
  onToggle,
}: {
  tool: Tool;
  busy: boolean;
  onReload: () => void;
  askFirst?: boolean;
  note?: string | null;
  onToggle: (action: string, enabled: boolean) => void;
}) {
  const { t } = useTranslation("tools");
  const stored = useStored();
  const { list } = useFormat();
  const [asking, setAsking] = useState(false);
  const refreshButton = useRef<HTMLButtonElement>(null);
  return (
    <section aria-labelledby="tool-actions" className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h2 id="tool-actions" className="text-[15px] font-medium">
          {t("sheet.actions", { count: tool.actions.length })}
        </h2>
        <Button ref={refreshButton} type="button" variant="ghost" size="sm" disabled={busy} onClick={() => (askFirst ? setAsking(true) : onReload())}>
          <RefreshCw /> {t("sheet.refresh")}
        </Button>
      </div>
      {asking && <RefreshDialog opener={refreshButton} onConfirm={onReload} onClose={() => setAsking(false)} />}
      {note && (
        <p role="status" className="text-[13px] text-muted">
          {note}
        </p>
      )}
      {tool.actionsError && (
        <p role="status" className="text-[13px] text-danger">
          {stored(tool.actionsError)}
        </p>
      )}
      {tool.actionsLeftOut.length > 0 && (
        <p role="status" className="text-[13px] text-danger">
          {t("sheet.leftOut", { count: tool.actionsLeftOut.length, names: list(tool.actionsLeftOut) })}
        </p>
      )}
      <p className="text-[13px] text-muted">{t("sheet.actionsNote")}</p>
      <ul className="space-y-0.5 rounded-xl bg-stripe p-1">
        {tool.actions.map((a) => (
          <ActionItem
            key={a.name}
            action={a}
            tool={tool.name}
            enabled={!tool.disabled.includes(a.name)}
            busy={busy}
            onChange={(enabled) => onToggle(a.name, enabled)}
          />
        ))}
        {tool.actions.length === 0 && <li className="px-4 py-3 text-[13px] text-muted">{t("sheet.noAction")}</li>}
      </ul>
    </section>
  );
}

/** One action: its name, description and parameters (the top-level properties of its input schema). */
export function ActionItem({
  action,
  tool,
  enabled,
  onChange,
  busy = false,
}: {
  action: Action;
  tool: string;
  enabled: boolean;
  onChange: (enabled: boolean) => void;
  busy?: boolean;
}) {
  const { t } = useTranslation("tools");
  const properties = (action.inputSchema.properties ?? {}) as Record<string, { type?: unknown; description?: unknown }>;
  const required = new Set(Array.isArray(action.inputSchema.required) ? (action.inputSchema.required as string[]) : []);
  return (
    <li className="space-y-1.5 px-4 py-3">
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          aria-label={t("sheet.enable", { tool, action: action.name })}
          checked={enabled}
          disabled={busy}
          onChange={(e) => onChange(e.target.checked)}
          className="mt-0.5 size-4 shrink-0 accent-[var(--color-accent)]"
        />
        <span className="break-all font-mono text-[13px] font-medium">{action.name}</span>
      </label>
      {!enabled && <p className="text-[12px] text-muted">{t("sheet.disabled")}</p>}
      {action.description && <p className="whitespace-pre-line text-[13px] text-muted">{action.description}</p>}
      {Object.keys(properties).length > 0 && (
        <ul className="space-y-0.5 text-[12.5px]">
          {Object.entries(properties).map(([param, schema]) => (
            <li key={param} className="text-muted">
              <span className="font-mono text-fg">{param}</span>
              {typeof schema.type === "string" && <span>{t("sheet.paramType", { type: schema.type })}</span>}
              {required.has(param) && <span>{t("sheet.required")}</span>}
              {typeof schema.description === "string" && <span>{t("sheet.paramDescription", { description: schema.description })}</span>}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
