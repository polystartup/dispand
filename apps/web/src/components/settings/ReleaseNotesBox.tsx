import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { SaveStatus } from "@/components/ui/save";
import { orpc } from "../../lib/api.ts";

/**
 * Stem reads release notes: on, Stem compares each plugin's newer version with the one installed and drafts fixes for
 * their owners. A workspace preference that starts nothing at once, so a checkbox whose sentence is the warning, no
 * dialog. Managers change it; a member reads that it is on.
 */
export function ReleaseNotesBox({ manages }: { manages: boolean }) {
  const { t } = useTranslation("plugins");
  const queryClient = useQueryClient();
  const current = useQuery(orpc.plugins.releaseNotes.queryOptions());
  const save = useMutation({
    ...orpc.plugins.setReleaseNotes.mutationOptions(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orpc.plugins.releaseNotes.key() }),
  });
  if (!current.data) return null;
  const on = !!current.data.by;
  if (!manages) return on ? <p className="mb-4 text-[14px] text-muted">{t("notes.memberOn")}</p> : null;
  return (
    <section aria-label={t("notes.label")} className="mb-6 rounded-2xl bg-surface px-5 py-4 shadow-card">
      <label className="flex items-start gap-3 text-[14px]">
        <input
          type="checkbox"
          className="mt-1 size-4 accent-[var(--color-accent)]"
          checked={on}
          disabled={save.isPending || (!on && !!current.data.cloudOnly)}
          onChange={(e) => save.mutate({ on: e.target.checked })}
        />
        <span>
          <span className="font-medium">{t("notes.label")}</span>
          <span className="mt-1 block max-w-[65ch] text-[13px] text-muted">{t("notes.text")}</span>
          {current.data.by && <span className="mt-1 block text-[12px] text-faint">{t("notes.by", { name: current.data.by.name })}</span>}
          {current.data.cloudOnly && <span className="mt-1 block text-[12px] text-danger">{t("notes.cloudOnly", { harness: current.data.cloudOnly })}</span>}
        </span>
      </label>
      <div className="mt-2 flex flex-wrap items-center gap-2 empty:hidden">
        <SaveStatus mutation={save} />
      </div>
    </section>
  );
}
