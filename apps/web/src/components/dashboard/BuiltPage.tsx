import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { api, orpc } from "../../lib/api.ts";
import type { PageCall } from "../../lib/page-calls.ts";
import { ArtifactFrame } from "../ArtifactFrame.tsx";

type Built = { version: number; code: string; by: string | null };

/**
 * A page an agent built, filling the screen: it runs as soon as it is opened, because a person approved this version of it.
 * A newer one (`latest`) waits for its reader to reload: what they typed in this one would be lost.
 */
export function BuiltPage({ id, latest, heading }: { id: string; latest: Built; heading: ReactNode }) {
  const { t } = useTranslation("dashboard");
  const queryClient = useQueryClient();
  const [failed, setFailed] = useState(false);
  const [built, setBuilt] = useState(latest);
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
      <header>
        {heading}
        {/* The agent wrote the title and the page: the app's own words say so, outside its frame. */}
        <p className="mt-1 text-[13px] text-muted">{built.by ? t("page.builtBy", { agent: built.by }) : t("page.builtByGone")}</p>
      </header>
      {latest.version !== version && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-soft py-1 pr-1 pl-4 text-[14px]">
          {t("page.newVersion")}
          <Button
            variant="ghost"
            onClick={() => {
              setFailed(false);
              setBuilt(latest);
            }}
          >
            {t("page.reload")}
          </Button>
        </div>
      )}
      {failed && (
        <p role="status" className="text-[14px] text-muted">
          {t("page.broken")}
        </p>
      )}
      <ArtifactFrame key={version} code={built.code} onFailed={() => setFailed(true)} onCall={ask} expanded approved />
    </div>
  );
}
