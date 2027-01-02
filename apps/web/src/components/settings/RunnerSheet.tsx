import { ownersAlone } from "@dispand/domain/access/settings";
import { cliTooOld } from "@dispand/runner-protocol";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { ItemAccess } from "../access/ItemAccess.tsx";
import { orpc } from "../../lib/api.ts";
import { AddRunner } from "./AddRunner.tsx";
import type { Runner } from "./HarnessSheet.tsx";
import { RunnerDisk } from "./RunnerDisk.tsx";
import { RunnerDrain } from "./RunnerDrain.tsx";
import { MoveRunner, RunnerWork } from "./MoveRunner.tsx";
import { cliLabels, FormField, missingKey } from "./parts.tsx";
import { Subscriptions } from "./Subscriptions.tsx";
import { useCan } from "../../lib/can.ts";

/** What the runner reported about its CLIs, in words. */
export function cliSummary(t: TFunction<"harnesses">, { clis, lastSeenAt }: Runner): string {
  const fault = (kind: "claude-code" | "codex", version: string) => {
    const min = cliTooOld(kind, clis);
    if (min) return t("runners.tooOld", { cli: cliLabels[kind], version, min });
    const provider = missingKey(kind, clis);
    return provider && t("runners.noKey", { cli: cliLabels[kind], version, provider: t(`provider.${provider}`) });
  };
  const parts = clis.claude ? [fault("claude-code", clis.claude) ?? t("runners.claude", { version: clis.claude })] : [];
  if (clis.codex)
    parts.push(
      fault("codex", clis.codex.version) ??
        t(clis.modelKeys?.includes("openai") ? "runners.codexKey" : clis.codex.signedIn ? "runners.codex" : "runners.codexSignedOut", {
          version: clis.codex.version,
        }),
    );
  return parts.length ? parts.join(" · ") : t(lastSeenAt ? "runners.noneDetected" : "runners.noCli");
}

/** Adds a runner (no `runner`) or renames and deletes one. Mount it only while open. */
export function RunnerSheet({ runner, onClose }: { runner?: Runner; onClose: () => void }) {
  const { t } = useTranslation("harnesses");
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-md">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">{runner ? t("runnerSheet.edit") : t("runnerSheet.add")}</SheetTitle>
          <SheetDescription>{t("runnerSheet.description")}</SheetDescription>
        </SheetHeader>
        <div className="px-6 pb-6">{runner ? <EditRunner runner={runner} onDone={onClose} /> : <AddRunner onCancel={onClose} onConnected={onClose} />}</div>
      </SheetContent>
    </Sheet>
  );
}

function EditRunner({ runner, onDone }: { runner: Runner; onDone: () => void }) {
  const { t } = useTranslation("harnesses");
  const [name, setName] = useState(runner.name);
  // Null until it is first asked, so its button takes the focus back but never as the sheet opens.
  const [confirming, setConfirming] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const update = useMutation(orpc.runners.update.mutationOptions());
  const revoke = useMutation(orpc.runners.revoke.mutationOptions());
  const install = useMutation(orpc.runners.installUpdate.mutationOptions());
  const refresh = useMutation(orpc.runners.refreshClis.mutationOptions());
  const busy = refresh.isPending || update.isPending || revoke.isPending || install.isPending;
  const manages = useCan("runners");
  // Who may rename or delete it: who manages runners, or its owner while it is Private (`runners.update`).
  const changes = manages || (runner.mine && ownersAlone(runner));
  // Revoking fails what still runs there: the confirmation says so, whoever's it is.
  const work = useQuery(orpc.runners.work.queryOptions({ input: { runnerId: runner.id } }));
  // Unknown (still loading, or failed) counts as remaining: deleting fails what runs there.
  const remains = !work.data || work.data.work.length > 0 || !!work.data.otherWork || work.data.tools.length > 0;
  const updating = runner.runnerUpdate === "updating";

  async function save() {
    setError(null);
    try {
      await update.mutateAsync({ runnerId: runner.id, name });
      onDone();
    } catch {
      setError(t("runnerSheet.saveFailed"));
    }
  }

  async function remove() {
    setError(null);
    try {
      await revoke.mutateAsync({ runnerId: runner.id });
      onDone();
    } catch (e) {
      const used = typeof e === "object" && e !== null && "code" in e && e.code === "CONFLICT";
      setError(used ? t("runnerSheet.inUse") : t("runnerSheet.deleteFailed"));
      setConfirming(false);
    }
  }

  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="space-y-2 text-[14px]">
        {runner.runnerUpdate === "current" && <p className="text-muted">{t("runnerSheet.current")}</p>}
        {(runner.runnerUpdate === "available" || runner.runnerUpdate === "failed" || updating) && (
          <>
            <p>{updating ? t("runnerSheet.updating") : runner.runnerUpdate === "failed" ? t("runnerSheet.failed") : t("runnerSheet.available")}</p>
            <Button type="button" disabled={busy || updating} onClick={() => install.mutate({ runnerId: runner.id })}>
              {updating ? t("runnerSheet.updatingButton") : t("runnerSheet.update")}
            </Button>
          </>
        )}
        {install.isError && (
          <p role="alert" className="text-danger">
            {t("runnerSheet.startFailed")}
          </p>
        )}
      </div>
      <div className="space-y-2 text-[14px]">
        <p role="status">{cliSummary(t, runner)}</p>
        <Button
          type="button"
          variant="outline"
          disabled={busy || updating || runner.status !== "online"}
          onClick={() => refresh.mutate({ runnerId: runner.id })}
        >
          {t(refresh.isPending ? "runnerSheet.refreshing" : "runnerSheet.refreshClis")}
        </Button>
        {refresh.isError && (
          <p role="alert" className="text-danger">
            {t("runnerSheet.refreshFailed")}
          </p>
        )}
      </div>
      {/* Mounted afresh for each stop, so a past Stop waiting is forgotten. */}
      <div className="space-y-2 text-[14px]">
        <ItemAccess item={{ kind: "runner", id: runner.id }} />
        {runner.owner && <p className="text-muted">{t("runnerSheet.registeredBy", { name: runner.owner.name })}</p>}
        {runner.paused && <p className="text-danger">{t("heldAccess.pausedDetail")}</p>}
        <p className="text-[13px] text-muted">{t("heldAccess.holds")}</p>
      </div>
      <RunnerDrain key={runner.draining ? "draining" : "running"} runner={runner} />
      <RunnerDisk runner={runner} />
      <Subscriptions runner={runner} />
      <RunnerWork runner={runner} />
      {manages && <MoveRunner runner={runner} />}
      <FormField label={t("runnerSheet.name")} htmlFor="runner-name">
        {/* eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the sheet just opened */}
        <Input id="runner-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required autoFocus readOnly={!changes} />
      </FormField>
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      {confirming ? (
        <div className="space-y-3 rounded-xl bg-stripe p-4">
          <p className="text-[14px]">{t("runnerSheet.confirm", { name: runner.name })}</p>
          {remains && <p className="text-[14px] text-danger">{t("runnerSheet.confirmWork")}</p>}
          <div className="flex gap-2">
            <Button type="button" variant="destructive" disabled={busy} onClick={() => void remove()}>
              {t("runnerSheet.delete")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setConfirming(false)}
              // eslint-disable-next-line jsx-a11y/no-autofocus -- the question replaces the button that had the focus
              autoFocus
            >
              {t("runnerSheet.keep")}
            </Button>
          </div>
        </div>
      ) : !changes ? null : (
        <div className="flex items-center gap-2 pt-1">
          <SaveButton pending={busy} disabled={busy || !name.trim()}>
            {t("runnerSheet.save")}
          </SaveButton>
          <Button type="button" variant="ghost" onClick={onDone}>
            {t("runnerSheet.cancel")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="ml-auto text-danger"
            disabled={busy}
            onClick={() => setConfirming(true)}
            // eslint-disable-next-line jsx-a11y/no-autofocus -- the question closed: the focus comes back to its button
            autoFocus={confirming === false}
          >
            {t("runnerSheet.deleteButton")}
          </Button>
        </div>
      )}
    </form>
  );
}
