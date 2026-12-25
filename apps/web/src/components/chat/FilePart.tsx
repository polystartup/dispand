import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import type { FileRef } from "@dispand/domain/messages/record-result.ts";
import { Download } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useFormat } from "../../lib/format.ts";

// A file the agent handed over in the chat (`files_save`). Download only: the link takes the authorized route, which
// sends it as an attachment, never shown in the app's origin (an HTML file stays a download).

export const FilePart: ToolCallMessagePartComponent<Record<string, never>, FileRef> = ({ result }) => {
  const { t } = useTranslation("chat");
  const format = useFormat();
  if (!result) return null;
  return (
    <section aria-label={t("fileFromAgent", { name: result.name })} className="flex min-w-0 flex-col gap-1 rounded-xl bg-surface p-3 shadow-card text-[13px]">
      <p className="text-[12px] text-muted">{t("file")}</p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <p className="break-words text-[15px] font-medium">{result.name}</p>
          <p className="text-muted">{format.size(result.size)}</p>
        </div>
        <Button asChild size="sm" variant="outline" className="min-h-11">
          <a href={`/files/${encodeURIComponent(result.attachmentId)}`} download aria-label={t("downloadFile", { name: result.name })}>
            <Download size={16} aria-hidden />
            {t("download")}
          </a>
        </Button>
      </div>
    </section>
  );
};
