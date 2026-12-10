import { HarnessModelPicker } from "../settings/HarnessModelPicker.tsx";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronDown, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { api, orpc } from "../../lib/api.ts";
import type { Agent } from "../settings/AgentEditor.tsx";

export function AssistantSettings({ agentId, agentName }: { agentId: string; agentName?: string }) {
  const { t } = useTranslation(["assistant", "messages", "common"]);
  const assistantName = agentName ?? t("messages:agent.assistant.name");
  const [open, setOpen] = useState(false);
  const agent = useQuery(orpc.agents.get.queryOptions({ input: { id: agentId } }));
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const harness = harnesses.data?.find((h) => h.id === agent.data?.harnessId);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" className="max-w-full gap-2 text-muted">
          <span className="truncate">{agent.data?.model ?? harness?.model ?? harness?.name ?? t("chooseModel")}</span>
          <span className="sr-only">{t("settings", { assistant: assistantName })}</span>
          <ChevronDown aria-hidden className="size-4" />
        </Button>
      </PopoverTrigger>
      {open && <SettingsPopover agentId={agentId} assistantName={assistantName} onClose={() => setOpen(false)} />}
    </Popover>
  );
}

function SettingsPopover({ agentId, assistantName, onClose }: { agentId: string; assistantName: string; onClose: () => void }) {
  const { t } = useTranslation(["assistant", "messages", "common"]);
  const agent = useQuery({ ...orpc.agents.get.queryOptions({ input: { id: agentId } }), refetchOnMount: "always" });
  return (
    <PopoverContent
      side="top"
      collisionPadding={8}
      aria-label={t("harnessAndModel")}
      className="max-h-[var(--radix-popover-content-available-height)] w-[39rem] overflow-auto rounded-xl border border-line p-2"
    >
      <div className="mb-1 flex items-center justify-between gap-2 pl-2">
        <h2 className="text-sm font-medium">{t("harnessAndModel")}</h2>
        <Button type="button" size="icon-sm" variant="ghost" aria-label={t("common:actions.close")} onClick={onClose}>
          <X aria-hidden />
        </Button>
      </div>
      {!agent.isFetchedAfterMount ? (
        <p>{t("common:loading")}</p>
      ) : agent.error ? (
        <p role="alert">{t("settingsFailed", { assistant: assistantName })}</p>
      ) : (
        agent.data && <SettingsForm agent={agent.data} assistantName={assistantName} onSaved={onClose} />
      )}
    </PopoverContent>
  );
}

function SettingsForm({ agent, assistantName, onSaved }: { agent: Agent; assistantName: string; onSaved: () => void }) {
  const { t } = useTranslation(["assistant", "messages", "common"]);
  const [harnessId, setHarnessId] = useState(agent.harnessId);
  const [effort, setEffort] = useState(agent.effort ?? null);
  const [model, setModel] = useState(agent.model ?? "");
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const harness = harnesses.data?.find((h) => h.id === harnessId);
  const update = useMutation(orpc.agents.update.mutationOptions());
  const save = useMutation({
    mutationFn: async () => {
      // The update procedure also takes these fields: read them fresh so a settings save keeps other edits.
      const current = await api.agents.get({ id: agent.id });
      return update.mutateAsync({
        id: current.id,
        name: current.name,
        systemPrompt: current.systemPrompt,
        skillPackageIds: current.skills.map((s) => s.packageId),
        toolIds: current.tools.filter((t) => t.explicit).map((t) => t.toolId),
        harnessId,
        effort: harness?.kind === "openai-compatible" ? null : effort,
        ...(model.trim() ? { model: model.trim() } : {}),
      });
    },
    onSuccess: onSaved,
  });
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        e.stopPropagation();
        save.mutate();
      }}
    >
      <HarnessModelPicker
        focusSearch
        harnessId={harnessId}
        model={model}
        effort={effort}
        onEffortChange={setEffort}
        disabled={save.isPending}
        onChange={(id, next) => {
          setHarnessId(id);
          setModel(next);
        }}
      />
      {save.error && (
        <p role="alert" className="text-[13px] text-danger">
          {save.error instanceof Error && "code" in save.error && save.error.code === "BAD_REQUEST"
            ? save.error.message
            : t("saveFailed", { assistant: assistantName })}
        </p>
      )}
      <div className="flex items-center justify-between gap-3 px-1">
        <p className="text-xs text-muted">{t("harnessAndModelText")}</p>
        <Button type="submit" disabled={save.isPending || !harness}>
          {t("saveSettings")}
        </Button>
      </div>
    </form>
  );
}
