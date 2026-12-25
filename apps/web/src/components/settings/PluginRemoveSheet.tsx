import { visibleText } from "@dispand/domain/visible-text";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { api, orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { Section } from "./parts.tsx";
import { type RemovalChoice, RemovalChoices, removalPlan } from "./PluginRemoval.tsx";

type Preview = Awaited<ReturnType<typeof api.plugins.uninstallPreview>>;

export function PluginRemoveSheet({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  const { t } = useTranslation("plugins");
  const preview = useQuery({
    ...orpc.plugins.uninstallPreview.queryOptions({ input: { id } }),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-lg">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">{t("remove.title", { name: visibleText(name) })}</SheetTitle>
          <SheetDescription>{t("remove.description")}</SheetDescription>
        </SheetHeader>
        <div className="px-6 pb-6">
          {preview.data && preview.isFetchedAfterMount && !preview.error ? (
            <RemoveForm id={id} preview={preview.data} onClose={onClose} />
          ) : preview.error ? (
            <p role="alert">{refusal(preview.error, t("remove.readFailed"))}</p>
          ) : (
            <p>{t("remove.reading")}</p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function RemoveForm({ id, preview, onClose }: { id: string; preview: Preview; onClose: () => void }) {
  const { t } = useTranslation("plugins");
  const uninstall = useMutation(orpc.plugins.uninstall.mutationOptions());
  // The choices made so far; an element asked about that has none yet is kept.
  const [state, setState] = useState<Record<string, RemovalChoice>>({});
  const plan = removalPlan(preview.elements, state);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await uninstall.mutateAsync({ id, reviewed: preview.reviewed, choices: plan.choices });
      onClose();
    } catch (e) {
      setError(refusal(e, t("remove.failed")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="space-y-6"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Section id="remove-elements" title={t("remove.inUse")}>
        <RemovalChoices plan={plan} busy={busy} onChange={(key, choice) => setState((prev) => ({ ...prev, [key]: choice }))} />
      </Section>
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {t("remove.failedTail", { error })}
        </p>
      )}
      <div className="flex gap-2">
        <SaveButton pending={busy} disabled={busy}>
          {busy ? t("remove.removing") : t("remove.submit")}
        </SaveButton>
        <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
          {t("remove.cancel")}
        </Button>
      </div>
    </form>
  );
}
