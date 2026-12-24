import { useMutation } from "@tanstack/react-query";
import { AlertTriangle, Check } from "lucide-react";
import { type RefObject, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "../../lib/api.ts";
import { useStored } from "@/lib/message";
import { useWorkspaces } from "../../lib/workspace.tsx";
import type { SignInMode } from "./WhoSignsIn.tsx";
import type { Tool } from "./ToolSheet.tsx";

/** Past this many names, the managers' line shows one row and "Show all". */
const FEW = 8;

/** What each person sees of a tool where each person signs in: their own account, and for managers who connected. */
export function OwnAccount({
  tool,
  busy,
  connecting,
  onConnect,
  onChanged,
}: {
  tool: Tool;
  busy: boolean;
  connecting: boolean;
  onConnect: () => void;
  onChanged: (tool: Tool) => void;
}) {
  const { t } = useTranslation("tools");
  const id = useId();
  const stored = useStored();
  const mine = tool.mine ?? null;
  // The tool's own `reauthorize` (its address must be replaced) wins over the person's state.
  const status = connecting
    ? "connecting"
    : tool.oauthStatus === "reauthorize"
      ? "reauthorize"
      : mine?.status === "connected" || mine?.status === "reauthorize"
        ? mine.status
        : "none";
  const disconnect = useMutation(orpc.tools.disconnectMine.mutationOptions({ onSuccess: onChanged }));
  const tick = useMutation(orpc.tools.setForTriggers.mutationOptions({ onSuccess: onChanged }));
  return (
    <section aria-labelledby={`${id}-title`} className="space-y-3">
      <h2 id={`${id}-title`} className="text-[15px] font-medium">
        {t("own.title")}
      </h2>
      <div role="status" aria-live="polite" className="space-y-1">
        <p className={`flex items-center gap-1.5 text-[13px] ${status === "reauthorize" ? "text-danger" : "text-muted"}`}>
          {status === "reauthorize" && <AlertTriangle aria-hidden className="size-4 shrink-0" />}
          {status === "connected" && <Check aria-hidden className="size-4 shrink-0" />}
          {t(`own.status.${status}`)}
        </p>
        {/* Why the caller's own sign-in failed: it only comes in their own `mine`. */}
        {mine?.error && <p className="text-[13px] text-danger">{stored(mine.error)}</p>}
      </div>
      <p className="text-[13px] text-muted">{t("own.help")}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={busy || connecting} onClick={onConnect}>
          {t(status === "reauthorize" || mine?.error ? "own.again" : "own.connect")}
        </Button>
        {(status === "connected" || status === "reauthorize") && (
          <Button type="button" variant="outline" disabled={disconnect.isPending} onClick={() => disconnect.mutate({ id: tool.id })}>
            {t("own.disconnect")}
          </Button>
        )}
      </div>
      {mine && (status === "connected" || status === "reauthorize") && (
        <div className="space-y-1">
          <label className="flex min-h-11 items-start gap-3 py-1.5 text-[14px]">
            <input
              type="checkbox"
              checked={mine.forTriggers}
              disabled={tick.isPending}
              aria-describedby={`${id}-tick`}
              onChange={(e) => tick.mutate({ id: tool.id, on: e.target.checked })}
              className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
            />
            <span>
              {t("own.tick")}
              <span id={`${id}-tick`} className="block text-[12px] text-faint">
                {t("own.tickText")}
              </span>
            </span>
          </label>
          {tick.isError && (
            <p role="alert" className="text-[13px] text-danger">
              {t("own.tickFailed")}
            </p>
          )}
        </div>
      )}
      {tool.people && <WhoConnected people={tool.people} />}
    </section>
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
      <h3 id={`${id}-title`} className="text-[13px] font-medium text-muted">
        {t("own.peopleTitle")}
      </h3>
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

/** A manager's "Change who signs in", and the dialog that asks first, whichever way it goes. */
export function ChangeWho({ tool, onChanged }: { tool: Tool; onChanged: (tool: Tool) => void }) {
  const { t } = useTranslation("tools");
  const { current } = useWorkspaces();
  const [asking, setAsking] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  if (!current || current.role === "member") return null;
  const to: SignInMode = tool.signInMode === "each" ? "shared" : "each";
  return (
    <div>
      <Button ref={opener} type="button" variant="outline" onClick={() => setAsking(true)}>
        {t("own.change")}
      </Button>
      {asking && <ModeDialog tool={tool} to={to} opener={opener} onClose={() => setAsking(false)} onChanged={onChanged} />}
    </div>
  );
}

function ModeDialog({
  tool,
  to,
  opener,
  onClose,
  onChanged,
}: {
  tool: Tool;
  to: SignInMode;
  opener: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onChanged: (tool: Tool) => void;
}) {
  const { t } = useTranslation("tools");
  const title = useRef<HTMLHeadingElement>(null);
  const set = useMutation(
    orpc.tools.setSignInMode.mutationOptions({
      onSuccess: (saved) => {
        onChanged(saved);
        onClose();
      },
    }),
  );
  return (
    // Kept open while the request is under way, so what it answers is shown here.
    <Dialog open onOpenChange={(open) => !open && !set.isPending && onClose()}>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          title.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          opener.current?.focus();
        }}
      >
        <DialogTitle ref={title} tabIndex={-1} className="outline-none">
          {t(`own.mode.${to}.title`)}
        </DialogTitle>
        <DialogDescription>{t(`own.mode.${to}.body`)}</DialogDescription>
        {set.isError && (
          <p role="alert" className="text-[13px] text-danger">
            {t("own.mode.failed")}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={set.isPending} onClick={() => set.mutate({ id: tool.id, mode: to })}>
            {t(`own.mode.${to}.confirm`)}
          </Button>
          <Button type="button" disabled={set.isPending} onClick={onClose}>
            {t("own.mode.keep")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** A manager's Refresh on a tool where each person signs in lists the actions with their own account for everyone: it asks first. */
export function RefreshDialog({ opener, onConfirm, onClose }: { opener: RefObject<HTMLButtonElement | null>; onConfirm: () => void; onClose: () => void }) {
  const { t } = useTranslation("tools");
  const title = useRef<HTMLHeadingElement>(null);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          title.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          opener.current?.focus();
        }}
      >
        <DialogTitle ref={title} tabIndex={-1} className="outline-none">
          {t("own.refresh.title")}
        </DialogTitle>
        <DialogDescription>{t("own.refresh.body")}</DialogDescription>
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
      </DialogContent>
    </Dialog>
  );
}
