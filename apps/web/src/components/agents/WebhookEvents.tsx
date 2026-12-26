import { EVENT_NAME, MAX_EVENT_NAME, MAX_EVENTS, type TriggerConfig } from "@dispand/domain/triggers/model";
import type { TFunction } from "i18next";
import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Textarea } from "@/components/ui/textarea";
import { useFormat } from "../../lib/format.ts";
import { FormField } from "../settings/parts.tsx";
import type { SignaturePreset } from "./WebhookSignature.tsx";

const EVENTS_FIELD = "webhook-events";

/** What a webhook trigger's event list filtered: how many times, and the last one. `name` null: no name. */
export type Filtered = { name: string | null; count: number; at: Date };

/** The names typed, once each. */
const eventNames = (text: string): string[] => [...new Set(text.split(/[\s,]+/).filter(Boolean))];

/** Why the names typed can't be saved, naming the first bad one; undefined when they can. */
function eventsProblem(text: string, t: TFunction<"agents">): string | undefined {
  const names = eventNames(text);
  const bad = names.find((name) => !EVENT_NAME.test(name));
  if (bad === undefined) return names.length > MAX_EVENTS ? t("sheet.problem.eventCount") : undefined;
  const name = bad.length > MAX_EVENT_NAME ? `${bad.slice(0, MAX_EVENT_NAME)}…` : bad;
  return t(/[^A-Za-z0-9_.:-]/.test(bad) ? "sheet.problem.eventName" : "sheet.problem.eventLong", { name });
}

export type EventList = ReturnType<typeof useEventList>;

/** The event list the sheet holds until it saves: as typed, and what is wrong with it once it was checked (on blur and on Save). */
export function useEventList(config?: TriggerConfig) {
  const { t } = useTranslation("agents");
  const saved = config?.kind === "webhook" ? (config.events ?? []) : [];
  const [text, setText] = useState(saved.join("\n"));
  const [error, setError] = useState<string>();
  return {
    saved,
    text,
    error,
    type: (typed: string) => {
      setText(typed);
      setError(undefined);
    },
    check: () => {
      const problem = eventsProblem(text, t);
      setError(problem);
      return problem;
    },
    focus: () => document.getElementById(EVENTS_FIELD)?.focus(),
    config: () => ({ kind: "webhook" as const, ...(text.trim() ? { events: eventNames(text) } : {}) }),
  };
}

/**
 * The only events that start a Job, one name per line, saved with the sheet. It follows the saved signature check: only
 * GitHub's and Stripe's name events, so without one a list filters every delivery, which the warning says.
 */
export function WebhookEvents({ preset, events }: { preset: SignaturePreset | null; events: EventList }) {
  const { t } = useTranslation("agents");
  const named = preset === "github" || preset === "stripe" ? preset : null;
  const listed = events.saved.length > 0 || events.text.trim() !== "";
  return (
    <div className="mt-2 grid gap-2">
      {/* Always there, so the warning is read when it appears. */}
      <div role="status" className="empty:hidden">
        {!named && listed && (
          <p className="flex gap-2 rounded-xl bg-danger/8 px-3 py-2.5 text-[13px]">
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-danger" />
            {t("webhook.events.warning")}
          </p>
        )}
      </div>
      {named || listed ? (
        <FormField label={t("webhook.events.label")} htmlFor={EVENTS_FIELD} hint={named ? t(`webhook.events.hint.${named}`) : undefined} error={events.error}>
          <Textarea
            id={EVENTS_FIELD}
            rows={3}
            spellCheck={false}
            autoCapitalize="none"
            autoComplete="off"
            className="min-h-22 font-mono"
            placeholder={named ? t(`webhook.events.placeholder.${named}`) : undefined}
            value={events.text}
            onChange={(e) => events.type(e.target.value)}
            onBlur={events.check}
          />
        </FormField>
      ) : (
        <p className="text-[13px] text-muted">{t("webhook.events.pointer")}</p>
      )}
    </div>
  );
}

/** The deliveries a list left out, by event name, newest first: the sender's text, shown as text only. */
export function FilteredEvents({ filtered, listed }: { filtered: Filtered[]; listed: boolean }) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  if (!listed && filtered.length === 0) return null;
  return (
    <div className="mt-2 grid gap-1 text-[13px]">
      <p className="font-medium text-muted">{t("webhook.filtered.title")}</p>
      <p className="text-muted">{t("webhook.filtered.text")}</p>
      {filtered.length === 0 ? (
        <p className="text-muted">{t("webhook.filtered.none")}</p>
      ) : (
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- it scrolls past 14 rem: the keyboard must reach it
        <div role="group" aria-label={t("webhook.filtered.title")} tabIndex={0} className="max-h-56 overflow-y-auto">
          <ul aria-label={t("webhook.filtered.title")} className="space-y-1">
            {filtered.map(({ name, count, at }) => (
              <li key={name ?? ""} className="flex flex-col sm:flex-row sm:justify-between sm:gap-x-3">
                {name === null ? (
                  <span className="text-muted">{t("webhook.filtered.noName")}</span>
                ) : (
                  <span title={name} className="line-clamp-2 min-w-0 break-all sm:line-clamp-1">
                    {name}
                  </span>
                )}
                <span className="sr-only">, </span>
                <span className="shrink-0 text-muted">
                  {t("webhook.filtered.row", { count, when: format.dateTime(at, { dateStyle: "short", timeStyle: "short" }) })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
