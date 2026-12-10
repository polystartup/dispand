import { EFFORTS, type Effort } from "@dispand/domain/harnesses/model";
import { useQuery } from "@tanstack/react-query";
import { Aperture, Asterisk, Blocks, Check, Cloud, Search, Terminal } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";
import type { Harness } from "./HarnessSheet.tsx";

const row = "flex min-h-9 w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-hover aria-pressed:bg-hover";

function HarnessIcon({ harness }: { harness: Harness }) {
  const Mark = harness.kind === "claude-code" || harness.kind === "anthropic" ? Asterisk : harness.kind === "openai-compatible" ? Blocks : Aperture;
  const Badge = harness.type === "cli" ? Terminal : Cloud;
  return (
    <span aria-hidden className="relative block size-6 shrink-0">
      <Mark className="size-5" />
      <Badge className="absolute -bottom-0.5 -right-0.5 size-3.5 rounded-sm bg-surface p-px" strokeWidth={2.25} />
    </span>
  );
}

export function HarnessModelPicker({
  harnessId,
  model,
  effort,
  disabled = false,
  focusSearch = false,
  onChange,
  onEffortChange,
}: {
  harnessId: string;
  model: string;
  effort: Effort | null;
  disabled?: boolean;
  focusSearch?: boolean;
  onChange: (harnessId: string, model: string) => void;
  onEffortChange: (effort: Effort | null) => void;
}) {
  const { t } = useTranslation(["agents", "harnesses", "common"]);
  const [search, setSearch] = useState("");
  const harnesses = useQuery(orpc.harnesses.list.queryOptions());
  const harness = harnesses.data?.find((h) => h.id === harnessId);
  const models = useQuery({ ...orpc.harnesses.models.queryOptions({ input: { harnessId } }), enabled: !!harness, retry: false, staleTime: 60_000 });
  const choices = [{ id: "", label: harness?.model ?? t("model.cliDefault") }, ...(models.data ?? []).filter((m) => m.id !== harness?.model || m.id === model)];
  if (model && !choices.some((m) => m.id === model)) choices.push({ id: model, label: model });
  const shown = choices.filter((m) => (m.label + " " + m.id).toLowerCase().includes(search.trim().toLowerCase()));
  const levelsFor = (id: string) => models.data?.find((m) => m.id === (id || harness?.model))?.efforts ?? EFFORTS;
  const levels = levelsFor(model);
  const showEffort = harness && harness.kind !== "openai-compatible" && (levels.length > 0 || effort !== null);
  function chooseModel(id: string) {
    onChange(harnessId, id);
    if (effort && !levelsFor(id).includes(effort)) onEffortChange(null);
  }
  const inherited = harness?.type === "cloud" && harness.effort;
  return (
    <fieldset disabled={disabled} className="@container min-w-0 overflow-hidden rounded-xl border border-line bg-surface">
      <div className={`grid grid-cols-[3rem_minmax(0,1fr)] ${showEffort ? "@min-[29rem]:grid-cols-[3rem_minmax(0,1fr)_10rem]" : ""}`}>
        <div
          role="group"
          aria-label={t("model.harness")}
          className="row-span-2 flex max-h-80 flex-col items-center gap-1 overflow-y-auto border-r border-line py-1"
        >
          {harnesses.data?.map((h) => {
            const label = h.name + " · " + t(`harnesses:sheet.type.${h.type}.label`);
            return (
              <button
                key={h.id}
                type="button"
                aria-label={label}
                title={label}
                aria-pressed={harnessId === h.id}
                className="grid size-10 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover aria-pressed:bg-hover aria-pressed:text-fg"
                onClick={() => {
                  if (harnessId !== h.id) {
                    onChange(h.id, "");
                    onEffortChange(null);
                    setSearch("");
                  }
                }}
              >
                <HarnessIcon harness={h} />
              </button>
            );
          })}
        </div>
        <div className="min-w-0 p-2">
          <label className="flex items-center gap-2 border-b border-line px-2 focus-within:border-accent">
            <Search aria-hidden className="size-4 shrink-0 text-muted" />
            <input
              // eslint-disable-next-line jsx-a11y/no-autofocus -- focus the search when the user opens the picker
              autoFocus={focusSearch}
              aria-label={t("model.find")}
              placeholder={t("model.findPlaceholder")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-10 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted"
            />
          </label>
          {!harness && (
            <p className="p-2 text-sm text-muted">
              {harnesses.isError ? t("model.harnessesFailed") : harnesses.isPending ? t("common:loading") : t("model.pickHarness")}
            </p>
          )}
          {harness && (
            <div role="group" aria-label={harness.name} className="max-h-60 space-y-0.5 overflow-y-auto pt-2">
              {shown.map((m) => (
                <button type="button" key={m.id} aria-pressed={model === m.id} className={row} onClick={() => chooseModel(m.id)}>
                  <span className="min-w-0 flex-1 break-words">{m.label}</span>
                  {!m.id && <span className="text-xs text-muted">{t("model.default")}</span>}
                  {model === m.id && <Check aria-hidden className="size-4 shrink-0" />}
                </button>
              ))}
              {models.isPending && (
                <p role="status" className="p-2 text-xs text-muted">
                  {t("common:loading")}
                </p>
              )}
              {models.isError && (
                <p role="status" className="p-2 text-xs text-muted">
                  {t("model.listFailed")}
                </p>
              )}
              {!shown.length && models.isSuccess && (
                <p role="status" className="p-2 text-sm text-muted">
                  {t("model.none")}
                </p>
              )}
            </div>
          )}
        </div>
        {showEffort && (
          <div role="group" aria-label={t("harnesses:cloud.effort")} className="border-t border-line p-2 @min-[29rem]:border-l @min-[29rem]:border-t-0">
            <p className="px-2.5 py-2 text-sm text-muted">{t("harnesses:cloud.effort")}</p>
            <div className="flex flex-wrap @min-[29rem]:block">
              {([null, ...levels] as const).map((level) => (
                <button
                  key={level ?? "default"}
                  type="button"
                  aria-pressed={effort === level}
                  className={row + " w-auto @min-[29rem]:w-full"}
                  onClick={() => onEffortChange(level)}
                >
                  <span className="flex-1">
                    {level
                      ? t(`harnesses:cloud.${level}`)
                      : inherited
                        ? t("model.inheritedEffort", { effort: t(`harnesses:cloud.${inherited}`) })
                        : t("model.default")}
                  </span>
                  {effort === level && <Check aria-hidden className="size-4 shrink-0" />}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      {harness && (
        <label className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line px-3 py-2 text-xs text-muted">
          <span>{t("model.model")}</span>
          <Input
            aria-label={t("model.model")}
            value={model}
            placeholder={harness.model ?? t("model.cliDefault")}
            onChange={(e) => chooseModel(e.target.value)}
            maxLength={100}
            className="h-8 min-w-24 flex-1"
          />
          <span className="max-w-full truncate" title={harness.name}>
            {harness.name}
          </span>
        </label>
      )}
    </fieldset>
  );
}
