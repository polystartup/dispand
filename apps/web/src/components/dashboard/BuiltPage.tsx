import { useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api.ts";
import type { PageCall } from "../../lib/page-calls.ts";
import { ArtifactFrame } from "../ArtifactFrame.tsx";

/** A page an agent built, filling the screen: it runs as soon as it is opened, because a person approved this version of it. */
export function BuiltPage({ id, built, heading }: { id: string; built: { version: number; code: string; by: string | null }; heading: ReactNode }) {
  const { t } = useTranslation("dashboard");
  const [failed, setFailed] = useState(false);
  const { version } = built;
  // The server allows only what this version was approved for, as the person who has it open.
  const ask = useCallback((call: PageCall) => api.pages.use({ id, version, call: call.name, input: call.arguments ?? {} }), [id, version]);
  return (
    <div data-full-width className="flex h-[calc(100dvh-7rem)] min-h-96 flex-col gap-4">
      <header>
        {heading}
        {/* The agent wrote the title and the page: the app's own words say so, outside its frame. */}
        <p className="mt-1 text-[13px] text-muted">{built.by ? t("page.builtBy", { agent: built.by }) : t("page.builtByGone")}</p>
      </header>
      {failed && (
        <p role="status" className="text-[14px] text-muted">
          {t("page.broken")}
        </p>
      )}
      <ArtifactFrame code={built.code} onFailed={() => setFailed(true)} onCall={ask} expanded approved />
    </div>
  );
}
