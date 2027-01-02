import { byList, openToAll } from "@dispand/domain/access/settings";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useId, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { visibleText } from "@dispand/domain/visible-text";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SaveButton } from "@/components/ui/save";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { type api, orpc } from "../../lib/api.ts";
import { useText } from "../../lib/message.ts";
import { refusal } from "../../lib/refusal.ts";
import { useCan } from "../../lib/can.ts";
import { AccessChoice, type Access } from "../settings/AgentAccess.tsx";
import { ModelSetting } from "../settings/AgentEditor.tsx";
import { FormField } from "../settings/parts.tsx";
import { ProposalGrants } from "../questions/ProposalGrants.tsx";
import { LockedInstructions } from "./AgentTemplate.tsx";

export const STARTS = ["scratch", "template", "existing"] as const;
export type Start = (typeof STARTS)[number];
const MAX_NAME = 100;
/** What a copy doesn't take, as **Not copied** lists it. */
const LEFT = ["memory", "jobs", "approvals", "budget", "triggers"] as const;

/** "Start": an empty agent, one of a plugin's templates, or a copy of an agent the person can read. */
export function StartChoice({ value, onChange }: { value: Start; onChange: (start: Start) => void }) {
  const { t } = useTranslation("agents");
  const id = useId();
  return (
    <fieldset className="mb-6 grid gap-2 sm:grid-cols-3">
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("new.start")}</legend>
      {STARTS.map((start) => (
        <label
          key={start}
          className="flex min-h-11 cursor-pointer items-start gap-3 rounded-2xl bg-surface px-4 py-3 text-[14px] font-medium shadow-card ring-accent has-[:checked]:ring-2"
        >
          <input
            type="radio"
            name={`${id}-start`}
            value={start}
            checked={value === start}
            onChange={() => onChange(start)}
            aria-describedby={`${id}-${start}`}
            className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
          />
          <span>
            {t(`new.${start}`)}
            <span id={`${id}-${start}`} className="block text-[12px] font-normal text-faint">
              {t(`new.${start}Text`)}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

type Template = Awaited<ReturnType<typeof api.agents.templates>>[number];

/** The templates of the workspace's installed plugins, by plugin; picking one shows what the agent made from it would be. */
export function TemplateStart({ harnessId }: { harnessId?: string }) {
  const { t } = useTranslation("agents");
  const templates = useQuery(orpc.agents.templates.queryOptions());
  const [picked, setPicked] = useState<Template | null>(null);
  const id = useId();
  if (templates.isError)
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("new.templatesFailed")}
      </p>
    );
  if (!templates.data) return null;
  if (!templates.data.length)
    return (
      <p className="text-[14px] text-muted">
        <Trans t={t} i18nKey="new.noTemplate" components={[<Link to="/settings/plugins" className="underline" />]} />
      </p>
    );
  const plugins = [...new Set(templates.data.map((d) => d.pluginId))];
  return (
    <div className="space-y-6">
      <fieldset className="space-y-4">
        <legend className="sr-only">{t("new.template")}</legend>
        {plugins.map((pluginId) => {
          const own = templates.data.filter((d) => d.pluginId === pluginId);
          return (
            <div key={pluginId} className="space-y-1">
              <h3 className="text-[13px] font-medium text-muted">{visibleText(own[0]!.plugin)}</h3>
              {own.map((d) => (
                <label key={d.name} className="flex min-h-11 items-start gap-3 py-1.5 text-[14px]">
                  <input
                    type="radio"
                    name={`${id}-template`}
                    checked={picked?.pluginId === d.pluginId && picked.name === d.name}
                    disabled={d.pending}
                    onChange={() => setPicked(d)}
                    className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
                  />
                  <span>
                    {visibleText(d.name)}
                    <span className="block text-[12px] text-faint">
                      {[d.description && visibleText(d.description), d.usedBy > 0 && t("new.usedBy", { count: d.usedBy }), d.pending && t("new.pending")]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          );
        })}
      </fieldset>
      {picked && <TemplateForm key={`${picked.pluginId}:${picked.name}`} template={picked} harnessId={harnessId} />}
    </div>
  );
}

/** An agent from `template`: its own name, description, harness and model, who has access, and its additional instructions; the plugin's part read-only. */
function TemplateForm({ template, harnessId: firstHarness }: { template: Template; harnessId?: string }) {
  const { t } = useTranslation("agents");
  const text = useText();
  const navigate = useNavigate();
  const ids = { name: useId(), description: useId(), extra: useId() };
  const [name, setName] = useState(template.name);
  const [description, setDescription] = useState(template.description);
  const [model, setModel] = useState({ harnessId: firstHarness ?? "", model: "" });
  const [access, setAccess] = useState<Access>("workspace");
  const [extra, setExtra] = useState("");
  const preview = useQuery({
    ...orpc.agents.templatePreview.queryOptions({ input: { pluginId: template.pluginId, template: template.name, harnessId: model.harnessId } }),
    enabled: !!model.harnessId,
  });
  const make = useMutation(orpc.agents.createFromTemplate.mutationOptions());
  // As the preview read it, with the `reviewed` it sends: the list's copy only until then, while Create waits.
  const shown = preview.data?.shown ?? template;
  const plugin = visibleText(template.plugin);
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        make.mutate(
          {
            pluginId: template.pluginId,
            template: template.name,
            name,
            description,
            harnessId: model.harnessId,
            model: model.model || null,
            access,
            ...(extra.trim() ? { extraInstructions: extra } : {}),
            // As the preview showed it: another version, or a table or tool set up since, is refused to be read again.
            ...(preview.data ? { reviewed: preview.data.reviewed } : {}),
          },
          { onSuccess: ({ id }) => void navigate({ to: "/settings/agents/$id", params: { id } }) },
        );
      }}
    >
      <FormField label={t("fields.name")} htmlFor={ids.name}>
        <Input id={ids.name} value={name} onChange={(e) => setName(e.target.value)} maxLength={MAX_NAME} required />
      </FormField>
      <FormField label={t("fields.description")} htmlFor={ids.description}>
        <Input id={ids.description} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
      </FormField>
      <ModelSetting
        harnessId={model.harnessId}
        model={model.model}
        effort={null}
        noEffort
        onEffortChange={() => {}}
        onChange={(harnessId, next) => setModel({ harnessId, model: next })}
      />
      <AccessChoice value={access} onChange={setAccess} />
      <section aria-label={t("new.fromTemplate")} className="space-y-2">
        <h3 className="text-[13px] font-medium text-muted">{t("new.fromTemplate")}</h3>
        <LockedInstructions plugin={template.plugin} text={shown.systemPrompt} />
        {shown.skills.length > 0 && <p className="text-[14px]">{t("new.skills", { names: shown.skills.map(visibleText).join(", ") })}</p>}
        {shown.tools.length > 0 && <p className="text-[14px]">{t("new.tools", { names: shown.tools.map(visibleText).join(", ") })}</p>}
      </section>
      <FormField label={t("template.extra")} htmlFor={ids.extra} hint={t("template.extraHint", { plugin })}>
        <Textarea id={ids.extra} value={extra} onChange={(e) => setExtra(e.target.value)} maxLength={100_000} rows={4} />
      </FormField>
      {preview.isError && (
        <p role="alert" className="text-[14px] text-danger">
          {refusal(preview.error, t("new.previewFailed"))}
        </p>
      )}
      {preview.data && (
        <div className="space-y-1 text-[14px] text-muted">
          {preview.data.tables.length > 0 && <p>{t("new.alsoTables", { names: preview.data.tables.map(visibleText).join(", ") })}</p>}
          {preview.data.waiting.map((w, i) => (
            <p key={i}>{text(w)}</p>
          ))}
          {/* What it is given besides, as Create confirms it; its instructions are shown above. */}
          <ProposalGrants item={{ tool: "agents_create_from_template", shown: { grants: { ...preview.data.grants, instructions: undefined } } }} />
        </div>
      )}
      <Actions>
        <SaveButton
          mutation={make}
          disabled={!name.trim() || !model.harnessId || !preview.isSuccess || preview.isFetching}
          errorText={refusal(make.error, t("new.failed"))}
        >
          {t("new.create")}
        </SaveButton>
      </Actions>
    </form>
  );
}

/** A copy of an agent the person can read, Stem left out: its name first, and what doesn't come along. */
export function ExistingStart({ from }: { from?: string }) {
  const { t } = useTranslation("agents");
  const navigate = useNavigate();
  const agents = useQuery(orpc.agents.list.queryOptions());
  const [sourceId, setSourceId] = useState(from ?? "");
  const [name, setName] = useState<string | null>(null);
  const make = useMutation(orpc.agents.duplicate.mutationOptions());
  // Its native plugins stay behind, unless whoever makes the copy installs plugins (`copyAgent`).
  const dropsNative = !useCan("plugins");
  const ids = { source: useId(), name: useId() };
  const choices = (agents.data ?? []).filter((a) => a.builtIn !== "assistant");
  const source = choices.find((a) => a.id === sourceId);
  // The longest name still says that it is a copy; never cut through a surrogate pair.
  const copyName = (of: string) => t("new.copyName", { name: of.slice(0, MAX_NAME - t("new.copyName", { name: "" }).length).replace(/[\uD800-\uDBFF]$/, "") });
  const shown = name ?? (source ? copyName(source.name) : "");
  if (agents.isError)
    return (
      <p role="alert" className="text-[14px] text-danger">
        {t("page.failed")}
      </p>
    );
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (source) make.mutate({ id: source.id, name: shown }, { onSuccess: ({ id }) => void navigate({ to: "/settings/agents/$id", params: { id } }) });
      }}
    >
      <FormField label={t("new.source")} htmlFor={ids.source}>
        <Select value={sourceId} onValueChange={(next) => (setSourceId(next), setName(null))}>
          <SelectTrigger id={ids.source} className="w-full">
            <SelectValue placeholder={t("new.pickSource")} />
          </SelectTrigger>
          <SelectContent>
            {choices.map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {visibleText(a.name)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FormField>
      {agents.data && from && !source && (
        <p role="alert" className="text-[14px] text-danger">
          {t("new.sourceGone")}
        </p>
      )}
      {source && (
        <>
          <FormField label={t("fields.name")} htmlFor={ids.name}>
            <Input id={ids.name} value={shown} onChange={(e) => setName(e.target.value)} maxLength={MAX_NAME} required />
          </FormField>
          {source.template && source.plugin && openToAll(source) && (
            <p className="text-[14px]">{t("new.keepsFollowing", { template: `${visibleText(source.plugin.name)}/${visibleText(source.template)}` })}</p>
          )}
          <section aria-labelledby={`${ids.source}-left`} className="space-y-1 rounded-xl bg-stripe p-4 text-[14px]">
            <h3 id={`${ids.source}-left`} className="font-medium">
              {t("new.notCopied")}
            </h3>
            <ul className="list-disc pl-5">
              {LEFT.map((item) => (
                <li key={item}>{t(`new.left.${item}`)}</li>
              ))}
              {dropsNative && <li>{t("new.left.native")}</li>}
              {byList(source) && <li>{t("new.left.list")}</li>}
            </ul>
          </section>
        </>
      )}
      <Actions>
        <SaveButton mutation={make} disabled={!source || !shown.trim()} errorText={refusal(make.error, t("new.failed"))}>
          {t("new.create")}
        </SaveButton>
      </Actions>
    </form>
  );
}

/** Create, and the way back to the agents, as the form from scratch has them. */
function Actions({ children }: { children: ReactNode }) {
  const { t } = useTranslation("agents");
  return (
    <div className="flex flex-wrap gap-2">
      {children}
      <Button asChild variant="ghost">
        <Link to="/settings/agents">{t("editor.back")}</Link>
      </Button>
    </div>
  );
}
