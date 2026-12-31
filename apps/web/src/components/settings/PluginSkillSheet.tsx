import { visibleText } from "@dispand/domain/visible-text";
import { ORPCError } from "@orpc/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { toBase64 } from "../../lib/utils.ts";
import { FormField } from "./parts.tsx";
import type { SkillPackage } from "./SkillEditor.tsx";
import { SkillAccess } from "./SkillAccess.tsx";
import { SkillFiles } from "./SkillFiles.tsx";
import { StemMarks } from "./StemMarks.tsx";

/**
 * The files of a plugin's skill package. A file its owner edits, adds or removes is theirs and
 * stays so through the plugin's updates; the others go on following the plugin.
 */
export function PluginSkillSheet({ pkg, onClose }: { pkg: SkillPackage; onClose: () => void }) {
  const { t } = useTranslation("plugins");
  const { packageId } = pkg;
  const queryClient = useQueryClient();
  const detail = useQuery(orpc.skills.get.queryOptions({ input: { packageId } }));
  const setFile = useMutation(orpc.skills.setFile.mutationOptions());
  const removeFile = useMutation(orpc.skills.removeFile.mutationOptions());
  const reset = useMutation(orpc.plugins.resetOverride.mutationOptions());
  // The file being written: one of the skill's, or a new one (`isNew`, its path typed), from the skill at `revision`.
  const [draft, setDraft] = useState<{ path: string; text: string; isNew: boolean; revision: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = setFile.isPending || removeFile.isPending || reset.isPending;

  const run = async (work: () => Promise<unknown>, fallback: string) => {
    setError(null);
    try {
      await work();
      return true;
    } catch (e) {
      setError(refusal(e, fallback));
      return false;
    }
  };

  async function edit(path: string) {
    await run(async () => {
      // A click shows its failure at once; query would otherwise take the client's retries.
      const { text, revision } = await queryClient.query({ ...orpc.skills.readFile.queryOptions({ input: { packageId, path } }), staleTime: 0, retry: false });
      if (text === null) throw new ORPCError("BAD_REQUEST", { message: t("skillSheet.notText", { path }) });
      setDraft({ path, text, isNew: false, revision });
    }, t("skillSheet.openFailed"));
  }

  async function save() {
    if (!draft) return;
    if (
      await run(
        () =>
          setFile.mutateAsync({
            packageId,
            path: draft.path.trim(),
            base64: toBase64(new TextEncoder().encode(draft.text)),
            revision: draft.revision,
          }),
        t("skillSheet.saveFailed"),
      )
    )
      setDraft(null);
  }

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-lg">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">{visibleText(pkg.name)}</SheetTitle>
          <SheetDescription>{t("skillSheet.description", { plugin: pkg.plugin && visibleText(pkg.plugin.name) })}</SheetDescription>
        </SheetHeader>
        <div className="space-y-5 px-6 pb-6">
          <SkillAccess pkg={pkg} />
          {error && (
            <p role="alert" className="text-[13px] text-danger">
              {error}
            </p>
          )}
          {detail.error && (
            <p role="alert" className="text-[13px] text-danger">
              {t("skillSheet.loadFailed")}
            </p>
          )}
          {draft ? (
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
            >
              <FormField label={t("skillSheet.path")} htmlFor="skill-file-path" hint={draft.isNew ? t("skillSheet.pathHint") : undefined}>
                <Input
                  id="skill-file-path"
                  className="font-mono"
                  value={draft.path}
                  readOnly={!draft.isNew}
                  onChange={(e) => setDraft({ ...draft, path: e.target.value })}
                  maxLength={500}
                  required
                />
              </FormField>
              <FormField label={t("skillSheet.content")} htmlFor="skill-file-text">
                <Textarea
                  id="skill-file-text"
                  className="font-mono text-[13px]"
                  rows={18}
                  value={draft.text}
                  onChange={(e) => setDraft({ ...draft, text: e.target.value })}
                />
              </FormField>
              <div className="flex items-center gap-2">
                <SaveButton pending={busy} disabled={busy || !draft.path.trim()}>
                  {t("skillSheet.save")}
                </SaveButton>
                <Button type="button" variant="ghost" onClick={() => setDraft(null)}>
                  {t("skillSheet.cancel")}
                </Button>
              </div>
            </form>
          ) : (
            detail.data && (
              <>
                {/* A file an update handed to Stem: where its decision is. */}
                <StemMarks kind="skill_file" id={packageId} labels={{}} onTaken={() => {}} />
                <SkillFiles
                  files={detail.data.files}
                  removed={detail.data.removed}
                  busy={busy}
                  onEdit={(path) => void edit(path)}
                  onRemove={(path) => void run(() => removeFile.mutateAsync({ packageId, path }), t("skillSheet.removeFailed"))}
                  onReset={(path) => void run(() => reset.mutateAsync({ kind: "skill", id: packageId, field: `file:${path}` }), t("skillSheet.resetFailed"))}
                />
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setDraft({ path: "", text: "", isNew: true, revision: detail.data.revision })}
                  >
                    {t("skillSheet.add")}
                  </Button>
                  <Button type="button" variant="ghost" onClick={onClose}>
                    {t("skillSheet.close")}
                  </Button>
                </div>
              </>
            )
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
