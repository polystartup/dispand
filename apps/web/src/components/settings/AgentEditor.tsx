import { openToAll, ownersAlone } from "@dispand/domain/access/settings";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { effectiveTools } from "@dispand/domain/agents/tools";
import { StorableText } from "@dispand/domain/workflows/model";
import { revalidateLogic, useForm, useSelector } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Lock, Pin, Tags, X } from "lucide-react";
import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import type { i18n } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { ViewOnly } from "../access/ViewOnly.tsx";
import { Input } from "@/components/ui/input";
import { HarnessModelPicker } from "./HarnessModelPicker.tsx";
import { EMPTY_RULE, isEmptyRule, ModelRuleEditor, type ModelRule } from "./ModelRuleEditor.tsx";
import { PickerField } from "./PickerPopup.tsx";
import { Textarea } from "@/components/ui/textarea";
import type { api } from "../../lib/api.ts";
import { orpc } from "../../lib/api.ts";
import { fieldErrors } from "../../lib/field-errors.ts";
import { useFormat } from "../../lib/format.ts";
import { messageText } from "../../lib/message.ts";
import { refusal } from "../../lib/refusal.ts";
import { ConsultList, type ConsultEntry, type ConsultMode } from "./ConsultList.tsx";
import { EscalationList, type EscalationEntry } from "./EscalationList.tsx";
import { ToolAsk } from "./ToolAsk.tsx";
import { CliRules } from "./CliRules.tsx";
import { NativePlugins } from "./NativePlugins.tsx";
import { CanWait } from "./CanWait.tsx";
import { PushDefaultBranch } from "./PushDefaultBranch.tsx";
import { ConsultSteering } from "./ConsultSteering.tsx";
import { type Access, AccessChoice, AgentAccess } from "./AgentAccess.tsx";
import { AgentSpending } from "./AgentSpending.tsx";
import { JobRights, type Rights } from "./JobRights.tsx";
import { SelfLearning } from "./SelfLearning.tsx";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { LockedInstructions } from "../agents/AgentTemplate.tsx";
import { BannerSlot, Empty, FormField, NextStep } from "./parts.tsx";
import { Switch } from "@/components/ui/switch";
import { useCan } from "../../lib/can.ts";

const LEFT_OUT_KINDS = ["skills", "runnerTools"] as const;

export type Agent = Awaited<ReturnType<typeof api.agents.get>>;

/** A tool as its lists name it: a plugin's under its plugin's name, so it never reads as one of the owner's. */
const toolLabel = (
  tool: { name: string; serverName: string; plugin: { name: string } | null; signInMode?: string } | undefined,
  t: (key: "editor.privateAccount", values: { tool: string }) => string,
) => tool && (tool.signInMode === "private" ? t("editor.privateAccount", { tool: tool.serverName }) : qualifiedName(tool.plugin?.name ?? null, tool.name));

type Labelled = NonNullable<Parameters<typeof toolLabel>[0]> & { id: string };

/** An effective tool with the name its lists give it: its row's label, else the name the agent holds it by. */
const named = <E extends { toolId: string }>(e: E, rows: Labelled[] | undefined, held: Agent["tools"] | undefined, t: Parameters<typeof toolLabel>[1]) => ({
  ...e,
  name:
    toolLabel(
      rows?.find((r) => r.id === e.toolId),
      t,
    ) ??
    held?.find((r) => r.toolId === e.toolId)?.name ??
    e.toolId,
});

/** Why the server refused the change, when it says so for a person to read; else `fallback`. */
const ErrorLine = ({ children }: { children: ReactNode }) => (
  <p role="alert" className="text-[13px] text-danger">
    {children}
  </p>
);
const reason = (e: unknown, fallback: string) => refusal(e, fallback, ["FORBIDDEN", "BAD_REQUEST"]);

/** The text fields as `agents.create` and `agents.update` check them; a blank name or no harness keeps the save disabled instead. */
const Texts = z.object({
  name: StorableText(100),
  description: StorableText(2000),
  systemPrompt: StorableText(100_000),
  extraInstructions: StorableText(100_000),
});
type Texts = z.input<typeof Texts>;

/** The text fields `Texts` refuses, each with the server's own message for its rule, naming the field by its label. */
function textErrors(value: Texts, labels: Record<keyof Texts, string>, i18n: i18n) {
  return fieldErrors(Texts.safeParse(value).error, (field, issue) => {
    const label = labels[field as keyof Texts];
    return messageText(
      i18n,
      issue.code === "too_big"
        ? { key: "validation.too_big.string", values: { field: label, count: Number(issue.maximum) } }
        : { key: "validation.unstorable", values: { field: label } },
    );
  });
}

/**
 * The values a save says it was read at: those of the fields it sends, and the template the form started with, so a save from a
 * page read before an unlink elsewhere is refused, its fields being laid out otherwise then.
 */
const readOf = (sent: object, was: Record<string, unknown>, template: string | null) => ({
  ...Object.fromEntries(Object.keys(sent).flatMap((key) => (key in READ_KEYS ? [[key, was[key]]] : []))),
  template,
});

/** What an update always takes, and its effort whenever the form gives it (`fieldsOf`). */
const ALWAYS_SENT = new Set(["name", "harnessId", "systemPrompt", "skillPackageIds", "toolIds", "effort"]);
/** The fields whose value as read an update checks (`agents.update`'s `read`). */
const READ_KEYS = {
  name: 1,
  description: 1,
  harnessId: 1,
  systemPrompt: 1,
  extraInstructions: 1,
  model: 1,
  bundles: 1,
  dataTables: 1,
  selfLearning: 1,
  consultMode: 1,
  escalateMode: 1,
  preferAgents: 1,
  skillPackageIds: 1,
  toolIds: 1,
  consults: 1,
  escalations: 1,
  modelRule: 1,
};

/** The form's values: the agent's, or a new agent's on `defaultHarnessId`. */
function initialValues(agent: Agent | undefined, defaultHarnessId: string | undefined) {
  const consultMode: ConsultMode = agent?.consultMode ?? "disabled";
  const consults: ConsultEntry[] = agent?.consults.map(({ agentId }) => ({ agentId })) ?? [];
  const escalateMode: ConsultMode = agent?.escalateMode ?? "disabled";
  const escalations: EscalationEntry[] = agent?.escalations ?? [];
  const rights: Rights = { bundles: agent?.bundles ?? [], dataTables: agent?.dataTables ?? "all" };
  return {
    name: agent?.name ?? "",
    description: agent?.description ?? "",
    harnessId: agent?.harnessId ?? defaultHarnessId ?? "",
    model: agent?.model ?? "",
    effort: agent?.effort ?? null,
    // Null: Fixed, on the harness and model above.
    modelRule: agent?.modelRule ?? null,
    systemPrompt: agent?.systemPrompt ?? "",
    // Sent after its plugin's instructions, for an agent made from a template: what its owner adds.
    extraInstructions: agent?.extraInstructions ?? "",
    skillPackageIds: agent?.skills.map((s) => s.packageId) ?? [],
    // Explicit tools only: the ones the skills require come with them.
    toolIds: agent?.tools.filter((t) => t.explicit).map((t) => t.toolId) ?? [],
    consultMode,
    consults,
    escalateMode,
    escalations,
    preferAgents: agent?.preferAgents ?? false,
    rights,
    selfLearning: agent?.selfLearning ?? [],
    // A new agent's, Private or Workspace: one there is has its own dialog, Custom included (`AgentAccess`).
    access: agent && ownersAlone(agent) ? ("private" as const) : ("workspace" as const),
  };
}

/** The form's values as `agents.create` and `agents.update` take them. */
const sentFields = (
  { rights, escalations, model, effort, access, ...value }: ReturnType<typeof initialValues>,
  agent: Agent | undefined,
  firstHarness: string | undefined,
) => ({
  ...value,
  ...(agent ? {} : { access }),
  // As the server keeps them: a value saved then read again is the same.
  name: value.name.trim(),
  // A rule picks its harness per session; the agent still names one, so a new rule agent takes the first.
  harnessId: value.harnessId || (value.modelRule ? (firstHarness ?? "") : ""),
  ...(effort !== (agent?.effort ?? null) || value.harnessId !== agent?.harnessId ? { effort } : {}),
  escalations: escalations.map(({ userId }) => ({ userId })),
  ...rights,
  model: model.trim() || null,
});

type EditorProps = {
  agent?: Agent;
  defaultHarnessId?: string;
  /** Whether it holds changes that aren't saved, told as that changes: a stable function. */ onUnsaved?: (unsaved: boolean) => void;
};

/** An agent a list may name: open to everyone, or gone. */
const openOrGone = (agent?: { access: string }) => !agent || openToAll(agent);

/** Create (no `agent`) or edit an agent. A new agent goes back to the list; both offer the next step. */
export function AgentEditor({ agent, defaultHarnessId, onUnsaved }: EditorProps) {
  const { t, i18n } = useTranslation("agents");
  const { t: tc } = useTranslation();
  const format = useFormat();
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const packages = useQuery(orpc.skills.list.queryOptions());
  const tools = useQuery(orpc.tools.list.queryOptions());
  const create = useMutation(orpc.agents.create.mutationOptions());
  const update = useMutation(orpc.agents.update.mutationOptions());
  // Which actions of the agent's own tools ask before use: saved one by one, apart from the form.
  const toolAsk = useQuery({ ...orpc.agents.toolAsk.queryOptions({ input: { id: agent?.id ?? "" } }), enabled: agent !== undefined });
  const asks = new Map((toolAsk.data ?? []).map((t) => [t.toolId, t.actions]));
  const setPermission = useMutation(orpc.agents.setToolPermission.mutationOptions());
  // Read once, as the editor mounts: a read of the agent again doesn't change what is being edited (the page remounts it when it must).
  const [defaultValues] = useState(() => initialValues(agent, defaultHarnessId));
  // What the server holds as far as this page knows: the values read, then each one saved.
  const [held, setHeld] = useState(defaultValues);
  const [saved, setSaved] = useState(false);
  const assistant = agent?.builtIn === "assistant";
  // View alone: it is read and used here, never changed (`edits`, the server's check).
  const locked = agent !== undefined && "edits" in agent && !agent.edits;
  const labels = {
    name: t("editor.name"),
    description: t("editor.description"),
    systemPrompt: t("editor.systemPrompt"),
    extraInstructions: t("template.extra"),
  };
  // Made from a template: its instructions are its plugin's, the owner's words go after them.
  // As read when the form started: an unlink made elsewhere meanwhile doesn't change the fields under a draft (the page starts it again on its own).
  const [template] = useState(() => (agent?.template && agent.plugin ? { plugin: agent.plugin.name, name: agent.template } : null));
  const form = useForm({
    defaultValues,
    // Checked on the first save, then as the fields change, so an error goes as its field is put right.
    validationLogic: revalidateLogic(),
    validators: { onDynamic: ({ value }) => ({ fields: textErrors(value, labels, i18n) }) },
    onSubmit: ({ value }) => save(value),
    // The last save's outcome is no more: this attempt was stopped before it was one.
    onSubmitInvalid: () => [create, update].forEach((mutation) => mutation.reset()),
  });
  const values = useSelector(form.store, (s) => s.values);
  const { skillPackageIds, toolIds, consultMode, escalateMode, rights } = values;
  const chosen = (packages.data ?? []).filter((p) => skillPackageIds.includes(p.packageId));
  const agentTools = effectiveTools(
    toolIds,
    chosen.map((p) => ({ name: p.name, requiredToolIds: p.requiredTools.map((t) => t.id) })),
  )
    .map((e) => named(e, tools.data, agent?.tools, t))
    .sort((a, b) => a.name.localeCompare(b.name));
  const addable = (tools.data ?? []).filter((t) => !agentTools.some((a) => a.toolId === t.id));
  const tables = useQuery(orpc.tables.list.queryOptions());
  const agents = useQuery(orpc.agents.list.queryOptions());
  const client = useQueryClient();
  // One the workspace opens lists no private agent.
  const consultable = (agents.data ?? []).filter((a) => openToAll(a) || ownersAlone(agent ?? values));
  const people = useQuery(orpc.agents.people.queryOptions());
  // What its CLI sessions will leave out: as the last save returned it, else as the page read it.
  const modelChosen = values.modelRule === null ? !!values.harnessId : !isEmptyRule(values.modelRule) && !!harnesses.data?.length;
  const leftOut = (update.data ?? agent)?.leftOut;
  const navigate = useNavigate();

  const fieldsOf = (value: typeof defaultValues) => sentFields(value, agent, harnesses.data?.[0]?.id);
  const unsaved = JSON.stringify(fieldsOf(values)) !== JSON.stringify(fieldsOf(held));
  useEffect(() => onUnsaved?.(unsaved), [onUnsaved, unsaved]);

  if (harnesses.data && harnesses.data.length === 0) {
    return (
      <Empty title={t("editor.noHarnessTitle")} text={t("editor.noHarnessText")}>
        <Button asChild>
          <Link to="/settings/harnesses">{t("editor.toHarnesses")}</Link>
        </Button>
      </Empty>
    );
  }

  /** Opened, it no longer lists the private agents it did: neither what was read of it, nor what is typed. */
  const listNoPrivate = async () => {
    // As the list is now, read again: an agent opened in the same save is listed still.
    const now = await client.query({ ...orpc.agents.list.queryOptions(), staleTime: 0 });
    const listed = (entries: ConsultEntry[]) => entries.filter((e) => openOrGone(now.find((a) => a.id === e.agentId)));
    setHeld((h) => ({ ...h, consults: listed(h.consults) }));
    form.setFieldValue("consults", listed);
  };

  async function save(values: typeof defaultValues) {
    try {
      const fields = fieldsOf(values);
      if (!agent) {
        const created = await create.mutateAsync(fields);
        // What its CLI sessions will leave out is told on its page.
        if ("leftOut" in created) await navigate({ to: "/settings/agents/$id", params: { id: created.id } });
        else await navigate({ to: "/settings/agents", search: { saved: true } });
        return;
      }
      // Only what the person changed (and what an update requires), with the values it was read at: a field an
      // approval moved since is refused, never written back, and one left out stays as it is now.
      const was: Record<string, unknown> = fieldsOf(held);
      const sent = Object.fromEntries(
        Object.entries(fields).filter(
          // A model goes with its harness: on another one, the one picked is said even if it has the same name.
          ([key, value]) =>
            ALWAYS_SENT.has(key) || (key === "model" && fields.harnessId !== was.harnessId) || JSON.stringify(value) !== JSON.stringify(was[key]),
        ),
      ) as typeof fields;
      const read = readOf(sent, was, template?.name ?? null);
      await update.mutateAsync({ ...sent, id: agent.id, read });
      setHeld(values);
      setSaved(true);
    } catch {
      // The save button says why, from the mutation's own error.
    }
  }

  return (
    <>
      {agent && <BannerSlot>{saved && <AgentSaved />}</BannerSlot>}
      <form
        className="rounded-2xl bg-surface p-6 shadow-card"
        onSubmit={(e) => {
          e.preventDefault();
          setSaved(false);
          void form.handleSubmit();
        }}
      >
        <ViewOnly locked={locked} why={t(assistant ? "editor.viewOnlyStem" : "editor.viewOnly")} className="space-y-5">
          {assistant && <p className="text-[13px] text-muted">{t("editor.builtIn", { assistant: agent.name })}</p>}
          <form.Field name="name">
            {(field) => (
              <FormField label={labels.name} htmlFor="agent-name" error={field.state.meta.errors[0]}>
                <Input
                  id="agent-name"
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                  maxLength={100}
                  required
                  disabled={assistant}
                  // eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the editor the person asked for
                  autoFocus={!agent}
                />
              </FormField>
            )}
          </form.Field>
          <form.Field name="description">
            {(field) => (
              <FormField label={labels.description} htmlFor="agent-description" hint={t("editor.descriptionHint")} error={field.state.meta.errors[0]}>
                <Textarea id="agent-description" value={field.state.value} onChange={(e) => field.handleChange(e.target.value)} maxLength={2000} rows={2} />
              </FormField>
            )}
          </form.Field>
          <WhoHasAccess agent={agent} value={values.access} skills={chosen} onNew={(next) => form.setFieldValue("access", next)} onOpened={listNoPrivate} />
          <ModelChoice
            rule={values.modelRule}
            onRuleChange={(rule) => form.setFieldValue("modelRule", rule)}
            toolIds={agentTools.map((tool) => tool.toolId)}
            agentName={values.name}
          >
            <ModelSetting
              labelHidden
              harnessId={values.harnessId}
              model={values.model}
              effort={values.effort}
              onEffortChange={(level) => form.setFieldValue("effort", level)}
              onChange={(id, next, level) => {
                form.setFieldValue("harnessId", id);
                form.setFieldValue("model", next);
                form.setFieldValue("effort", level);
              }}
            />
          </ModelChoice>
          <section aria-labelledby="agent-skills" className="space-y-2">
            <h3 id="agent-skills" className="text-[13px] font-medium text-muted">
              {t("editor.skills")}
            </h3>
            {packages.data?.length === 0 ? (
              <p className="text-[13px] text-faint">
                <Trans
                  t={t}
                  i18nKey="editor.noSkills"
                  components={{ add: <Link to="/settings/skills" target="_blank" className="underline" />, hint: <span className="sr-only" /> }}
                />
              </p>
            ) : (
              <ul className="space-y-0.5 rounded-xl bg-stripe p-1">
                {packages.data?.map((p) => (
                  <li key={p.packageId}>
                    <label className="flex items-start gap-3 px-3 py-2 text-[14px]">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={skillPackageIds.includes(p.packageId)}
                        onChange={(e) => form.setFieldValue("skillPackageIds", toggled(skillPackageIds, p.packageId, e.target.checked))}
                      />
                      <span className="min-w-0">
                        <span className="block font-medium">{p.name}</span>
                        <span className="block text-[13px] text-muted">
                          {p.plugin ? `${t("editor.fromPlugin", { plugin: p.plugin.name })} ` : ""}
                          {p.description}
                        </span>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
            <RestrictedSkills skills={agent?.skills ?? []} chosen={skillPackageIds} onChange={(ids) => form.setFieldValue("skillPackageIds", ids)} />
            {packages.error && !packages.data && (
              <p role="alert" className="text-[13px] text-danger">
                {t("editor.skillsFailed")}
              </p>
            )}
          </section>
          <section aria-labelledby="agent-tools" className="space-y-2">
            <h3 id="agent-tools" className="text-[13px] font-medium text-muted">
              {t("editor.tools")}
            </h3>
            {agentTools.length === 0 ? (
              <p className="text-[13px] text-faint">{t("editor.noTools")}</p>
            ) : (
              <ul className="space-y-0.5 rounded-xl bg-stripe p-1">
                {agentTools.map((tool) => (
                  <li key={tool.toolId} className="space-y-1.5 px-3 py-2 text-[14px]">
                    <div className="flex items-center justify-between gap-3">
                      <span className="min-w-0 truncate">{tool.name}</span>
                      {tool.lockedBy.length > 0 ? (
                        <span className="flex shrink-0 items-center gap-1.5 text-[13px] text-muted">
                          <Lock aria-hidden className="size-3.5" />
                          {t("editor.fromSkill", { skills: format.list(tool.lockedBy) })}
                        </span>
                      ) : (
                        <button
                          type="button"
                          aria-label={t("editor.removeTool", { name: tool.name })}
                          className="-my-2 -mr-2 grid size-11 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover"
                          onClick={() =>
                            form.setFieldValue(
                              "toolIds",
                              toolIds.filter((id) => id !== tool.toolId),
                            )
                          }
                        >
                          <X className="size-3.5" />
                        </button>
                      )}
                    </div>
                    {asks.get(tool.toolId) ? (
                      <ToolAsk
                        tool={tool.name}
                        actions={asks.get(tool.toolId)!}
                        busy={setPermission.isPending}
                        limited={{ agentId: agent!.id, toolId: tool.toolId }}
                        onChange={(action, permission) => setPermission.mutate({ agentId: agent!.id, toolId: tool.toolId, action, permission })}
                      />
                    ) : (
                      tool.lockedBy.length === 0 && agent && toolAsk.isSuccess && <p className="text-[12px] text-faint">{t("editor.saveToChoose")}</p>
                    )}
                    {setPermission.error && setPermission.variables.toolId === tool.toolId && (
                      <ErrorLine>{reason(setPermission.error, t("editor.permissionFailed", { action: setPermission.variables.action }))}</ErrorLine>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {agent && agentTools.some((tool) => tools.data?.find((row) => row.id === tool.toolId)?.catalogId === "github") && (
              <PushDefaultBranch agentId={agent.id} on={agent.pushDefaultBranch} />
            )}
            {addable.length > 0 && (
              <Select value="" onValueChange={(id) => form.setFieldValue("toolIds", [...toolIds, id])}>
                <SelectTrigger aria-label={t("editor.addTool")} className="w-full">
                  <SelectValue placeholder={t("editor.addTool")} />
                </SelectTrigger>
                <SelectContent>
                  {addable.map((row) => (
                    <SelectItem key={row.id} value={row.id}>
                      {toolLabel(row, t)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {tools.data?.length === 0 && (
              <p className="text-[13px] text-faint">
                <Trans
                  t={t}
                  i18nKey="editor.noMcp"
                  components={{ add: <Link to="/settings/tools" target="_blank" className="underline" />, hint: <span className="sr-only" /> }}
                />
              </p>
            )}
            {tools.error && !tools.data && (
              <p role="alert" className="text-[13px] text-danger">
                {t("editor.toolsFailed")}
              </p>
            )}
          </section>
          {agent && <SavedAgentSettings agent={agent} />}
          <JobRights
            rights={rights}
            tables={(tables.data ?? []).map((t) => ({ id: t.id, name: qualifiedName(t.plugin?.name ?? null, t.name), managersOnly: t.managersOnly }))}
            onChange={(next) => form.setFieldValue("rights", next)}
          />
          {agent && <AgentSpending agentId={agent.id} name={agent.name} />}
          {assistant && <EditInSpending />}
          <SelfLearning targets={values.selfLearning} onChange={(next) => form.setFieldValue("selfLearning", next)} />
          <ConsultList
            {...(agent ? { agentId: agent.id } : {})}
            bundles={rights.bundles}
            mode={consultMode}
            entries={values.consults}
            agents={consultable}
            onModeChange={(next) => form.setFieldValue("consultMode", next)}
            onChange={(next) => form.setFieldValue("consults", next)}
          />
          <EscalationList
            mode={escalateMode}
            entries={values.escalations}
            members={people.data ?? []}
            onModeChange={(next) => form.setFieldValue("escalateMode", next)}
            onChange={(next) => form.setFieldValue("escalations", next)}
          />
          {/* Shown only when it may ask both; hidden, it keeps its value. */}
          {consultMode !== "disabled" && escalateMode !== "disabled" && (
            <PreferAgents checked={values.preferAgents} onChange={(next) => form.setFieldValue("preferAgents", next)} />
          )}
          {template ? (
            <>
              <LockedInstructions plugin={template.plugin} text={values.systemPrompt} />
              <form.Field name="extraInstructions">
                {(field) => (
                  <FormField
                    label={labels.extraInstructions}
                    htmlFor="agent-extra"
                    hint={t("template.extraHint", { plugin: template.plugin })}
                    error={field.state.meta.errors[0]}
                  >
                    <Textarea
                      id="agent-extra"
                      value={field.state.value}
                      onChange={(e) => field.handleChange(e.target.value)}
                      maxLength={100_000}
                      rows={6}
                      className="min-h-32 rounded-xl font-mono text-[13px]"
                    />
                  </FormField>
                )}
              </form.Field>
            </>
          ) : (
            <form.Field name="systemPrompt">
              {(field) => (
                <FormField label={labels.systemPrompt} htmlFor="agent-prompt" hint={t("editor.systemPromptHint")} error={field.state.meta.errors[0]}>
                  <Textarea
                    id="agent-prompt"
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    maxLength={100_000}
                    rows={10}
                    className="min-h-48 rounded-xl font-mono text-[13px]"
                  />
                </FormField>
              )}
            </form.Field>
          )}
          {leftOut &&
            LEFT_OUT_KINDS.map(
              (kind) =>
                leftOut[kind].names.length > 0 && (
                  <p key={kind} role="status" className="text-[13px] text-danger">
                    {tc(`agent.leftOut.${kind}`, { count: leftOut[kind].names.length, max: leftOut[kind].max, names: format.list(leftOut[kind].names) })}
                  </p>
                ),
            )}
          <div className="flex flex-wrap gap-2">
            <SaveButton mutation={[create, update]} errorText={t("editor.saveFailed")} disabled={!values.name.trim() || !modelChosen}>
              {agent ? t("editor.save") : t("editor.create")}
            </SaveButton>
            <Button asChild variant="ghost">
              <Link to="/settings/agents">{t("editor.back")}</Link>
            </Button>
          </div>
        </ViewOnly>
      </form>
    </>
  );
}

/**
 * How the agent's model is chosen: Fixed (`children`, the harness and model it always runs on) or Match tags (`rule`).
 * Back to Fixed and again, the tags chosen meanwhile come back.
 */
function ModelChoice({
  rule,
  onRuleChange,
  toolIds,
  agentName,
  children,
}: {
  rule: ModelRule | null;
  onRuleChange: (rule: ModelRule | null) => void;
  toolIds: string[];
  agentName: string;
  children: ReactNode;
}) {
  const { t } = useTranslation("agents");
  const [draft, setDraft] = useState(rule ?? EMPTY_RULE);
  const modes = [
    { tags: false, label: t("rule.fixed"), Icon: Pin },
    { tags: true, label: t("rule.tags"), Icon: Tags },
  ];
  return (
    <section aria-labelledby="agent-model" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="agent-model" className="text-[13px] font-medium text-muted">
          {t("model.model")}
        </h3>
        <div role="group" aria-label={t("rule.modes")} className="inline-flex gap-0.5 rounded-xl bg-active p-1">
          {modes.map(({ tags, label, Icon }) => (
            <button
              key={label}
              type="button"
              aria-pressed={(rule !== null) === tags}
              onClick={() => onRuleChange(tags ? draft : null)}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-[9px] px-3 text-sm font-medium text-muted hover:bg-hover aria-pressed:bg-surface aria-pressed:font-semibold aria-pressed:text-fg aria-pressed:shadow-card"
            >
              <Icon size={15} aria-hidden />
              {label}
            </button>
          ))}
        </div>
      </div>
      {rule ? (
        <ModelRuleEditor
          rule={rule}
          onChange={(next) => {
            setDraft(next);
            onRuleChange(next);
          }}
          toolIds={toolIds}
          agentName={agentName}
        />
      ) : (
        children
      )}
    </section>
  );
}

/** Who has access: a new agent's goes with its other fields, one there is has its own save (`AgentAccess`). Not Stem's, which is the workspace's. */
function WhoHasAccess(props: {
  agent?: Agent;
  value: Access;
  skills: { packageId: string; name: string }[];
  onNew: (access: Access) => void;
  onOpened: () => void;
}) {
  const { agent, value, skills, onNew, onOpened } = props;
  if (!agent) return <AccessChoice value={value} follows={skills} onChange={onNew} />;
  if (agent.builtIn === "assistant") return <StemAccess />;
  return <AgentAccess agent={agent} onOpened={onOpened} />;
}

/** Stem's "Who has access": everyone, with why it takes no other setting. */
function StemAccess() {
  const { t } = useTranslation("agents");
  return (
    <section className="space-y-1">
      <h3 className="text-[13px] font-medium text-muted">{t("access.label")}</h3>
      <p className="text-[14px]">{t("access.stem")}</p>
    </section>
  );
}

/** The agent's harness, model and effort: a button saying them, which opens the chat's lists. */
export function ModelSetting({
  labelHidden,
  ...picker
}: Omit<ComponentProps<typeof HarnessModelPicker>, "oneColumn" | "agentPicker" | "disabledModelSelection"> & { labelHidden?: boolean }) {
  const { t } = useTranslation(["agents", "harnesses"]);
  const harness = useQuery(orpc.harnesses.list.queryOptions()).data?.find((h) => h.id === picker.harnessId);
  // The picker's own query: the same key, so one request.
  const models = useQuery({
    ...orpc.harnesses.models.queryOptions({ input: { harnessId: picker.harnessId } }),
    enabled: !!harness,
    retry: false,
    staleTime: 60_000,
  });
  const effort = harness?.kind === "openai-compatible" ? null : picker.effort;
  const modelId = picker.model || harness?.model;
  const value = harness
    ? [
        harness.name,
        (modelId && (models.data?.find((m) => m.id === modelId)?.label ?? modelId)) || t("model.cliDefault"),
        effort && t(`harnesses:cloud.${effort}`),
      ]
        .filter(Boolean)
        .join(" · ")
    : t("model.pickHarness");
  return (
    <PickerField label={t("model.model")} labelHidden={labelHidden} value={value} className="w-[40rem]">
      {(oneColumn) => <HarnessModelPicker {...picker} oneColumn={oneColumn} />}
    </PickerField>
  );
}

/** Stem's budget is read on its page: managers change it in Settings › Spending. */
function EditInSpending() {
  const { t } = useTranslation("agents");
  if (!useCan("budgets")) return null;
  return (
    <Link to="/settings/spending" className="block text-[13px] underline">
      {t("editor.editInSpending")}
    </Link>
  );
}

/** The switch that has the agent's `ask` tool list agents first; shown only while it may ask both. */
function PreferAgents({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  const { t } = useTranslation("agents");
  return (
    <label className="flex items-start justify-between gap-3 text-[14px]">
      <span>
        {t("preferAgents.label")}
        <span className="block text-[12px] text-faint">{t("preferAgents.text")}</span>
      </span>
      <Switch
        aria-label={t("preferAgents.label")}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-1 size-4 accent-[var(--color-accent)]"
      />
    </label>
  );
}

/** The CLI permissions the agent's sessions remembered: each removed on its own, apart from the form. */
// Settings saved one by one, apart from the form: only an agent that exists has them.
function SavedAgentSettings({ agent }: { agent: Agent }) {
  return (
    <>
      <CanWait agentId={agent.id} canWait={agent.canWait} />
      {/* As saved: only an agent that changes the workspace is steered by a consult. */}
      {agent.bundles.includes("configure") && <ConsultSteering agentId={agent.id} keepsOwnSettings={agent.keepsOwnSettings} />}
      <NativePlugins agentId={agent.id} />
      <AgentCliRules agentId={agent.id} />
    </>
  );
}

function AgentCliRules({ agentId }: { agentId: string }) {
  const { t } = useTranslation("agents");
  const cliRules = useQuery(orpc.agents.cliRules.queryOptions({ input: { id: agentId } }));
  const removeCliRule = useMutation(orpc.agents.removeCliRule.mutationOptions());
  return (
    <>
      {cliRules.data && (
        <CliRules
          rules={cliRules.data}
          busy={removeCliRule.isPending}
          onRemove={(rule) => removeCliRule.mutate({ id: agentId, cli: rule.cli, rule: rule.rule })}
        />
      )}
      {cliRules.error && (
        <p role="alert" className="text-[13px] text-danger">
          {t("editor.cliRulesFailed")}
        </p>
      )}
      {removeCliRule.error && (
        <p role="alert" className="text-[13px] text-danger">
          {t("editor.cliRuleRemoveFailed")}
        </p>
      )}
    </>
  );
}

export function AgentSaved() {
  const { t } = useTranslation("agents");
  return (
    <NextStep title={t("editor.saved")}>
      <Button asChild>
        <Link to="/settings/workflows">{t("editor.nextWorkflow")}</Link>
      </Button>
    </NextStep>
  );
}

/** `ids` with `id` in or out. */
const toggled = (ids: string[], id: string, on: boolean) => (on ? [...ids, id] : ids.filter((other) => other !== id));

/** Skills of the agent its reader can't open: never named, they may only take one off. */
function RestrictedSkills({ skills, chosen, onChange }: { skills: Agent["skills"]; chosen: string[]; onChange: (ids: string[]) => void }) {
  const { t } = useTranslation("agents");
  const restricted = skills.filter((s) => "restricted" in s && s.restricted && chosen.includes(s.packageId));
  if (restricted.length === 0) return null;
  return (
    <ul className="space-y-0.5 rounded-xl bg-stripe p-1">
      {restricted.map((s, i) => (
        <li key={s.packageId} className="flex min-h-11 items-center justify-between gap-3 px-3 py-1 text-[14px]">
          <span className="text-muted">{t("editor.restrictedSkill")}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={t("editor.removeRestricted", { n: i + 1 })}
            onClick={() => onChange(toggled(chosen, s.packageId, false))}
          >
            {t("editor.removeSkill")}
          </Button>
        </li>
      ))}
    </ul>
  );
}
