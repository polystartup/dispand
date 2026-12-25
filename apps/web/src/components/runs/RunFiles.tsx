import { Download } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useFormat } from "../../lib/format.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";

/**
 * The files a Job handed over (`files_save`), from its own messages, in the order it handed them, each once: the same
 * downloads as its chat's cards, for whoever reads the Job. Nothing when it handed none.
 */
export function RunFiles({ messages }: { messages: RunSnapshot["messages"] }) {
  const { t } = useTranslation(["runs", "chat"]);
  const format = useFormat();
  const files = [
    ...new Map(
      messages.flatMap((m) => (m.role === "tool" && m.result && "kind" in m.result && m.result.kind === "file" ? [[m.result.attachmentId, m.result]] : [])),
    ).values(),
  ];
  if (files.length === 0) return null;
  return (
    <section aria-labelledby="run-files" className="mb-6 rounded-2xl bg-surface px-5 py-4 shadow-card">
      <h2 id="run-files" className="text-[16px] font-medium">
        {t("files")}
      </h2>
      <ul className="mt-2 flex flex-col divide-y divide-[var(--line)]">
        {files.map((f) => (
          <li key={f.attachmentId} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
            <div className="min-w-0 flex-1">
              <p className="break-words text-[14px] font-medium">{f.name}</p>
              <p className="text-[13px] text-muted">{format.size(f.size)}</p>
            </div>
            <Button asChild size="sm" variant="outline" className="min-h-11">
              <a href={`/files/${encodeURIComponent(f.attachmentId)}`} download aria-label={t("chat:downloadFile", { name: f.name })}>
                <Download size={16} aria-hidden />
                {t("chat:download")}
              </a>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
