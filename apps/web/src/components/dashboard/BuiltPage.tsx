import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { api, orpc } from "../../lib/api.ts";
import { useAskForPage } from "../../lib/ask-agent.ts";
import { lastOwnInput } from "../../lib/own-inputs.ts";
import { clickedCall, clickedOnly, type PageCall } from "../../lib/page-calls.ts";
import { isReadOnlyRefusal } from "../../lib/role-change.ts";
import { isReader } from "../../lib/roles.ts";
import { type Permission, useWorkspaces } from "../../lib/workspace.tsx";
import { ArtifactFrame } from "../ArtifactFrame.tsx";
import { ItemAccess } from "../access/ItemAccess.tsx";
import { PageVersions } from "./PageVersions.tsx";

type Built = { version: number; code: string; tableGone: boolean; managersOnly?: true; permissions?: Permission[] };

/**
 * A page an agent built, filling the screen under the app's top bar, which holds its menu on a phone: it runs as soon as it is opened, because a person approved this version of it.
 * A newer one (`latest`) waits for its reader to reload: what they typed in this one would be lost. One they went back to
 * themselves is taken at once.
 */
export function BuiltPage({
  page,
  latest,
  heading,
}: {
  page: { id: string; title: string; edits: boolean };
  latest: Built;
  heading: (onRestored: (version: number) => void) => ReactNode;
}) {
  const { id } = page;
  const { t } = useTranslation(["dashboard", "common", "chat"]);
  const queryClient = useQueryClient();
  const [failed, setFailed] = useState(false);
  const { role, permissions: held = [] } = useWorkspaces().current ?? {};
  const reader = isReader(role);
  // The server refused a reader's write: said above the page, whose code may not show it.
  const [refused, setRefused] = useState(false);
  const [built, setBuilt] = useState(latest);
  // The version on screen as last read: its table may have closed to its reader, or reopened, since.
  if (latest.version === built.version && latest !== built) setBuilt(latest);
  const [goingBack, setGoingBack] = useState(false);
  const askAgent = useAskForPage();
  const take = (next: Built) => {
    setFailed(false);
    setBuilt(next);
  };
  // Only the version they chose: another that came in right after waits, as any does.
  const restored = (made: number) => {
    const now = queryClient.getQueryData(orpc.pages.get.queryKey({ input: { id } }))?.built;
    if (now?.version === made) take(now);
  };
  const header = useRef<HTMLElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const wentBack = useRef(false);
  const { version } = built;
  // A page's change of Dispand needs a click in the page, not the app's own (`trackOwnInputs`, from the app's first render).
  const [click, wait] = [t("chat:pageNeedsClick"), t("chat:pageClickAgain")];
  const onClick = useMemo(() => clickedOnly(() => navigator.userActivation?.isActive ?? false, lastOwnInput, { click, wait }), [click, wait]);
  // The server allows only what this version was approved for, as the person who has it open.
  const ask = useCallback(
    async (call: PageCall) => {
      onClick(call);
      try {
        // Past `onClick`: an act the server takes only with the app's word that its person clicked in the page.
        return await api.pages.use({ id, version, call: call.name, input: call.arguments ?? {}, ...(clickedCall(call) ? { clicked: true as const } : {}) });
      } catch (err) {
        if (isReadOnlyRefusal(err)) setRefused(true);
        // Maybe replaced since it was opened: read again, which then offers the new one.
        if ((err as { code?: string }).code === "CONFLICT") void queryClient.invalidateQueries({ queryKey: orpc.pages.get.key({ input: { id } }) });
        throw err;
      }
    },
    [id, version, queryClient, onClick],
  );
  return (
    <div
      data-fills-screen
      className="flex h-[calc(100dvh-3rem-var(--top-gap)-var(--notice-height,0px))] flex-col pb-[env(safe-area-inset-bottom)] md:h-[calc(100dvh-var(--notice-height,0px))]"
    >
      <header ref={header} tabIndex={-1} data-focus-inset className="outline-none md:flex md:items-center md:gap-4 md:px-4 md:py-0.5">
        <div className="min-w-0 md:flex-1">{heading(restored)}</div>
        {/* Who has access, as on a widget page, in the title's row so the page keeps the screen below it; a reader is never
            told (the dialog is a member's). On a phone, whose title is a compact line, the list of pages says it. */}
        {!reader && (
          <div className="shrink-0 max-md:hidden">
            <ItemAccess item={{ kind: "page", id }} />
          </div>
        )}
      </header>
      {/* It informs, never asks: someone without these permissions opening the same page sees those parts refused. */}
      {built.permissions?.some((p) => held.includes(p)) && (
        <p role="note" className="bg-soft px-4 py-2 text-[14px]">
          {t("page.usesManagerRights")}
        </p>
      )}
      {reader && refused && (
        <p role="status" className="bg-soft px-4 py-3 text-[14px]">
          {t("common:readOnlyRefused")}
        </p>
      )}
      {latest.version !== version && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 bg-soft py-1 pr-1 pl-4 text-[14px]">
          {t("page.newVersion")}
          <Button variant="ghost" onClick={() => take(latest)}>
            {t("page.reload")}
          </Button>
        </div>
      )}
      {latest.version === version && (failed || latest.tableGone) && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 bg-soft py-1 pr-1 pl-4 text-[14px]">
          <p role="status" className="py-2">
            {t(latest.tableGone ? "page.tableGone" : "page.broken")}
          </p>
          {/* Ways to fix it, for whoever may change the page. */}
          {page.edits && (
            <div className="flex flex-wrap max-sm:-ml-3">
              <Button variant="ghost" onClick={() => void askAgent(t("page.fixDraft", { title: page.title }), id)}>
                {t("page.askFix")}
              </Button>
              {latest.version > 1 && (
                <Button
                  ref={back}
                  variant="ghost"
                  onClick={() => {
                    wentBack.current = false;
                    setGoingBack(true);
                  }}
                >
                  {t("page.usePrevious")}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {goingBack && (
        <PageVersions
          page={page}
          previous
          onClose={() => setGoingBack(false)}
          onRestored={(made) => {
            wentBack.current = true;
            restored(made);
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            // The button that opened it goes away once the page went back, or when another version came in.
            ((!wentBack.current && back.current) || header.current)?.focus();
          }}
        />
      )}
      {built.managersOnly ? (
        // A deleted table is said above, alone.
        !built.tableGone && (
          <p role="status" className="px-5 py-4 text-[14px] text-muted">
            {t("page.managersOnly")}
          </p>
        )
      ) : (
        <ArtifactFrame key={version} code={built.code} onFailed={() => setFailed(true)} onCall={ask} expanded approved closed={"closed" in built} />
      )}
    </div>
  );
}
