import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { api, orpc } from "../../lib/api.ts";
import { useAskForPage } from "../../lib/ask-agent.ts";
import type { PageCall } from "../../lib/page-calls.ts";
import { ArtifactFrame } from "../ArtifactFrame.tsx";
import { PageVersions } from "./PageVersions.tsx";

type Built = { version: number; code: string; by: string | null; tableGone: boolean };

/**
 * A page an agent built, filling the screen: it runs as soon as it is opened, because a person approved this version of it.
 * A newer one (`latest`) waits for its reader to reload: what they typed in this one would be lost. One they went back to
 * themselves is taken at once.
 */
export function BuiltPage({
  page,
  latest,
  heading,
}: {
  page: { id: string; title: string };
  latest: Built;
  heading: (onRestored: (version: number) => void) => ReactNode;
}) {
  const { id } = page;
  const { t } = useTranslation("dashboard");
  const queryClient = useQueryClient();
  const [failed, setFailed] = useState(false);
  const [built, setBuilt] = useState(latest);
  const [goingBack, setGoingBack] = useState(false);
  const pages = useQuery(orpc.pages.list.queryOptions());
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
  // The server allows only what this version was approved for, as the person who has it open.
  const ask = useCallback(
    async (call: PageCall) => {
      try {
        return await api.pages.use({ id, version, call: call.name, input: call.arguments ?? {} });
      } catch (err) {
        // Maybe replaced since it was opened: read again, which then offers the new one.
        if ((err as { code?: string }).code === "CONFLICT") void queryClient.invalidateQueries({ queryKey: orpc.pages.get.key({ input: { id } }) });
        throw err;
      }
    },
    [id, version, queryClient],
  );
  return (
    <div data-full-width className="flex h-[calc(100dvh-7rem)] min-h-96 flex-col gap-4">
      <header ref={header} tabIndex={-1} className="outline-none">
        {heading(restored)}
        {/* The agent wrote the title and the page: the app's own words say so, outside its frame. */}
        <p className="mt-1 text-[13px] text-muted">{built.by ? t("page.builtBy", { agent: built.by }) : t("page.builtByGone")}</p>
      </header>
      {latest.version !== version && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-soft py-1 pr-1 pl-4 text-[14px]">
          {t("page.newVersion")}
          <Button variant="ghost" onClick={() => take(latest)}>
            {t("page.reload")}
          </Button>
        </div>
      )}
      {latest.version === version && (failed || latest.tableGone) && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 rounded-xl bg-soft py-1 pr-1 pl-4 text-[14px]">
          <p role="status" className="py-2">
            {t(latest.tableGone ? "page.tableGone" : "page.broken")}
          </p>
          <div className="flex flex-wrap max-sm:-ml-3">
            <Button variant="ghost" onClick={() => askAgent(t("page.fixDraft", { title: page.title }), pages.data?.find((p) => p.id === id)?.builtById)}>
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
      <ArtifactFrame key={version} code={built.code} onFailed={() => setFailed(true)} onCall={ask} expanded approved />
    </div>
  );
}
