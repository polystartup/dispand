import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useStored } from "@/lib/message";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { selectClass } from "../data/NewFieldPopover.tsx";
import type { Trigger } from "./TriggerList.tsx";

/**
 * Try it: one Job now from a saved Schedule, Poll or Table change trigger, on or off, then its run page. A poll's starts on
 * `itemId`, an item a check just showed; a Table change's on `eventId`, a recorded change (`TryChange`). Where the agent
 * can't run a trial, the button is off and says why.
 */
export function TryTrigger({ trigger, itemId, eventId, label }: { trigger: Trigger; itemId?: string; eventId?: string; label: string }) {
  const { t } = useTranslation("agents");
  const stored = useStored();
  const navigate = useNavigate();
  const hint = useId();
  const tried = useMutation(
    orpc.jobs.try.mutationOptions({ onSuccess: ({ runId }) => void navigate({ to: "/settings/workflows/runs/$runId", params: { runId } }) }),
  );
  const refused = "tryRefused" in trigger ? trigger.tryRefused : null;
  return (
    <div className="grid gap-1.5">
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!!refused || tried.isPending}
          aria-describedby={hint}
          onClick={() => tried.mutate({ triggerId: trigger.id, ...(itemId === undefined ? {} : { itemId }), ...(eventId === undefined ? {} : { eventId }) })}
        >
          {tried.isPending ? t("try.running") : label}
        </Button>
      </div>
      <p id={hint} className="text-[13px] text-muted">
        {refused ? stored(refused) : t("try.hint")}
      </p>
      {tried.error && (
        <p role="alert" className="text-[13px] text-danger">
          {tried.error.message}
        </p>
      )}
    </div>
  );
}

/**
 * Try it on a recorded change, for a saved Table change trigger: the latest changes of its table it watches and whose row
 * meets its conditions now (`jobs.tryChanges`), one picked, then `TryTrigger` on it. A change its conditions refuse isn't
 * listed.
 */
export function TryChange({ trigger }: { trigger: Trigger }) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const note = useId();
  const changes = useQuery(orpc.jobs.tryChanges.queryOptions({ input: { triggerId: trigger.id } }));
  const [picked, setPicked] = useState<string>();
  const list = changes.data ?? [];
  const eventId = picked && list.some((c) => c.eventId === picked) ? picked : list[0]?.eventId;
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("try.change.legend")}</legend>
      {changes.isPending ? (
        <p className="text-[13px] text-muted">{t("try.change.loading")}</p>
      ) : changes.error ? (
        <p role="alert" className="text-[13px] text-danger">
          {changes.error.message}
        </p>
      ) : list.length === 0 ? (
        <p className="text-[13px] text-muted">{t("try.change.none")}</p>
      ) : (
        <>
          <label htmlFor="try-change" className="text-[13px] font-medium">
            {t("try.change.label")}
          </label>
          <select id="try-change" className={selectClass} value={eventId} aria-describedby={note} onChange={(e) => setPicked(e.target.value)}>
            {list.map((c) => (
              <option key={c.eventId} value={c.eventId}>
                {t("try.change.option", {
                  when: format.dateTime(c.at, { dateStyle: "short", timeStyle: "short" }),
                  operation: t(`try.change.${c.operation as "created"}`),
                  row: c.row || t("try.change.noLabel"),
                })}
                {c.fields.length > 0 ? t("try.change.fields", { fields: c.fields.join(", ") }) : ""}
              </option>
            ))}
          </select>
          <p id={note} className="text-[13px] text-muted">
            {t("try.change.note")}
          </p>
          <TryTrigger trigger={trigger} eventId={eventId} label={t("try.change.button")} />
        </>
      )}
    </fieldset>
  );
}
