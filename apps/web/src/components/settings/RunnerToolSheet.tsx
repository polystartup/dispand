import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { orpc } from "../../lib/api.ts";
import { FormField, RunnerCommand } from "./parts.tsx";
import { PollableActions } from "./PollableActions.tsx";
import { errorMessage, ToolActions, type Tool } from "./ToolSheet.tsx";

type Props = {
  /** The runner tool being edited; absent when adding one. */
  tool?: Tool;
  /** When adding: the name and the server to preselect, and the catalog entry they come from. */
  suggested?: { name: string; runnerTool: string; catalogId?: string };
  onClose: () => void;
  onSaved: (tool: Tool) => void;
};

/**
 * "Add runner tool": one of the MCP servers a runner's own config names, picked by its runner.
 * Dispand never learns its command or keys. Mount it only while open.
 */
export function RunnerToolSheet({ tool, suggested, onClose, onSaved }: Props) {
  const { t } = useTranslation("tools");
  const runners = useQuery(orpc.runners.list.queryOptions({ refetchInterval: 5000 }));
  const [name, setName] = useState(tool?.name ?? suggested?.name ?? "");
  const [runnerId, setRunnerId] = useState(tool?.runnerId ?? "");
  const [runnerTool, setRunnerTool] = useState(tool?.runnerTool ?? suggested?.runnerTool ?? "");
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState(tool);
  // As the form opened on it: what differs is what the person changed.
  const [opened] = useState(tool);

  const create = useMutation(orpc.tools.create.mutationOptions());
  const update = useMutation(orpc.tools.update.mutationOptions());
  const refresh = useMutation(orpc.tools.refresh.mutationOptions());
  const del = useMutation(orpc.tools.delete.mutationOptions());
  const addServer = useMutation(orpc.plugins.addServer.mutationOptions());
  const actionEnabled = useMutation(
    orpc.tools.setActionEnabled.mutationOptions({
      onSuccess: (saved) => setCurrent(saved),
      onError: (e) => setError(errorMessage(e, t("sheet.actionFailed"))),
    }),
  );
  const busy = actionEnabled.isPending || create.isPending || update.isPending || del.isPending || refresh.isPending;

  const runner = runners.data?.find((r) => r.id === runnerId);
  // A plugin's stdio server: no server of the runner's own to pick; its runner must allow it (`allow-plugin`).
  const server = current?.pluginServer;
  // Without its plugin's server (removed, or no longer offered): the owner may point it at one of the runner's own.
  const fromPlugin = !!server;
  const orphan = !!current && current.kind === "runner" && !current.runnerTool && !server;
  const allowArgs = current && server ? `allow-plugin ${current.id} ${server.plugin}@${server.digest}` : "";
  // The servers the picked runner reports, and the saved one even if it no longer does.
  const servers = [...new Set([...(runner?.tools ?? []), ...(current && current.runnerId === runnerId && current.runnerTool ? [current.runnerTool] : [])])];

  async function save() {
    setError(null);
    try {
      const saved = opened
        ? // Only what the person changed: the rest may have been changed by someone else since the sheet opened.
          await update.mutateAsync({
            id: opened.id,
            ...(name !== opened.name ? { name } : {}),
            ...(runnerId !== (opened.runnerId ?? "") || runnerTool !== (opened.runnerTool ?? "") ? { runnerId, ...(fromPlugin ? {} : { runnerTool }) } : {}),
          })
        : await create.mutateAsync({ kind: "runner", name, runnerId, runnerTool, ...(suggested?.catalogId ? { catalogId: suggested.catalogId } : {}) });
      onSaved(saved);
    } catch (e) {
      setError(errorMessage(e, t("sheet.saveFailed")));
    }
  }

  async function reload() {
    if (!current) return;
    setError(null);
    try {
      setCurrent(await refresh.mutateAsync({ id: current.id }));
    } catch {
      setError(t("sheet.refreshFailed"));
    }
  }

  async function remove() {
    if (!current) return;
    setError(null);
    try {
      await del.mutateAsync({ id: current.id });
      onClose();
    } catch (e) {
      setError(errorMessage(e, t("sheet.deleteFailed")));
    }
  }

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-lg">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">{current ? current.name : t("runnerSheet.add")}</SheetTitle>
          <SheetDescription>
            {server
              ? t("runnerSheet.pluginDescription", { plugin: server.plugin })
              : orphan
                ? t(current.plugin ? "runnerSheet.noServerDescription" : "runnerSheet.removedDescription")
                : t("runnerSheet.description")}
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-8 px-6 pb-6">
          <form
            className="space-y-5"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <FormField label={t("sheet.name")} htmlFor="runner-tool-name">
              {/* eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the sheet just opened */}
              <Input id="runner-tool-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required autoFocus={!current} />
            </FormField>
            <FormField label={t("runnerSheet.runner")} htmlFor="runner-tool-runner">
              <Select
                value={runnerId}
                onValueChange={(v) => {
                  setRunnerId(v);
                  if (!runners.data?.find((r) => r.id === v)?.tools.includes(runnerTool)) setRunnerTool(suggested?.runnerTool ?? "");
                }}
              >
                <SelectTrigger id="runner-tool-runner" className="w-full">
                  <SelectValue placeholder={t("runnerSheet.pickRunner")} />
                </SelectTrigger>
                <SelectContent>
                  {runners.data?.map((r) => (
                    <SelectItem key={r.id} value={r.id}>
                      {r.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
            {!fromPlugin && (
              <FormField
                label={t("runnerSheet.server")}
                htmlFor="runner-tool-server"
                hint={
                  runner && servers.length === 0
                    ? t("runnerSheet.noServer")
                    : runner && suggested && !servers.includes(suggested.runnerTool)
                      ? t("runnerSheet.notReported", { server: suggested.runnerTool })
                      : t("runnerSheet.serverHint")
                }
              >
                <Select value={runnerTool} onValueChange={setRunnerTool} disabled={!runner}>
                  <SelectTrigger id="runner-tool-server" className="w-full">
                    <SelectValue placeholder={t("runnerSheet.pickServer")} />
                  </SelectTrigger>
                  <SelectContent>
                    {servers.map((s) => (
                      <SelectItem key={s} value={s}>
                        {s}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FormField>
            )}
            {server && (
              <div className="space-y-3 text-[13px]">
                <FormField label={t("runnerSheet.command")} htmlFor="runner-tool-command">
                  <code id="runner-tool-command" className="block break-all rounded-lg bg-hover px-3 py-2">
                    {[server.entry.command, ...(server.entry.args ?? [])].join(" ")}
                  </code>
                </FormField>
                {!server.commandIsFile && (
                  <p role="note" className="text-danger">
                    {t("runnerSheet.notAFile")}
                  </p>
                )}
                <FormField label={t("runnerSheet.digest")} htmlFor="runner-tool-digest">
                  <code id="runner-tool-digest" className="block break-all rounded-lg bg-hover px-3 py-2">
                    {server.digest}
                  </code>
                </FormField>
                <div className="space-y-1.5">
                  <p className="text-[13px] font-medium text-muted">{t("runnerSheet.allow")}</p>
                  <RunnerCommand kind={runner?.kind ?? "unknown"} label={t("runnerSheet.allow")} command={allowArgs} />
                </div>
                {/* Offered once the form is saved: adding opens the new tool, which would drop unsaved edits. */}
                {current.plugin && name === current.name && runnerId === (current.runnerId ?? "") && (
                  <AddElsewhere
                    runners={(runners.data ?? []).filter((r) => r.id !== current.runnerId)}
                    add={(runnerId) => addServer.mutateAsync({ pluginId: current.plugin!.id, server: server.server, runnerId, digest: server.digest })}
                    onAdded={onSaved}
                  />
                )}
              </div>
            )}
            {error && (
              <p role="alert" className="text-[13px] text-danger">
                {error}
              </p>
            )}
            <div className="flex items-center gap-2 pt-1">
              <SaveButton pending={busy} disabled={busy || !name.trim() || !runnerId || (!fromPlugin && !servers.includes(runnerTool))}>
                {current ? t("sheet.save") : t("runnerSheet.addTool")}
              </SaveButton>
              <Button type="button" variant="ghost" onClick={onClose}>
                {current ? t("sheet.close") : t("sheet.cancel")}
              </Button>
              {current && !current.plugin && (
                <Button type="button" variant="ghost" className="ml-auto text-danger" disabled={busy} onClick={() => void remove()}>
                  {t("sheet.delete")}
                </Button>
              )}
            </div>
          </form>

          {current && (
            <ToolActions
              tool={current}
              busy={busy}
              onReload={() => void reload()}
              onToggle={(action, enabled) => actionEnabled.mutate({ toolId: current.id, action, enabled })}
            />
          )}
          {current && <PollableActions toolId={current.id} />}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** A plugin's stdio server added on another runner: another tool, named for that runner. */
function AddElsewhere({
  runners,
  add,
  onAdded,
}: {
  runners: { id: string; name: string }[];
  add: (runnerId: string) => Promise<Tool>;
  onAdded: (tool: Tool) => void;
}) {
  const { t } = useTranslation("tools");
  const [runnerId, setRunnerId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  if (!runners.length) return null;
  async function submit() {
    setError(null);
    setPending(true);
    try {
      onAdded(await add(runnerId));
    } catch (e) {
      setError(errorMessage(e, t("sheet.saveFailed")));
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="space-y-1.5">
      <p className="text-[13px] font-medium text-muted">{t("runnerSheet.addElsewhere")}</p>
      <p className="text-[13px] text-muted">{t("runnerSheet.addElsewhereHint")}</p>
      <div className="flex items-center gap-2">
        <Select value={runnerId} onValueChange={setRunnerId}>
          <SelectTrigger aria-label={t("runnerSheet.addElsewhere")} className="w-full">
            <SelectValue placeholder={t("runnerSheet.pickRunner")} />
          </SelectTrigger>
          <SelectContent>
            {runners.map((r) => (
              <SelectItem key={r.id} value={r.id}>
                {r.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button type="button" variant="outline" disabled={!runnerId || pending} onClick={() => void submit()}>
          {t("runnerSheet.addOn")}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
