import { ownersAlone } from "@dispand/domain/access/settings";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SaveButton } from "@/components/ui/save";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { List } from "./parts.tsx";

type Limit = { id: string; name: string; maxWorking: number; working: number; queued: number; access: string; mine: boolean };

/** One harness's limit: what works and waits now, and the limit, changed in place. */
function LimitRow({ limit, manages }: { limit: Limit; manages: boolean }) {
  const { t } = useTranslation("harnesses");
  const format = useFormat();
  const [value, setValue] = useState(String(limit.maxWorking));
  const [editing, setEditing] = useState(false);
  // Changed elsewhere (another tab, an approved proposal): the field follows unless it is being edited.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!editing) setValue(String(limit.maxWorking));
  }, [limit.maxWorking, editing]);
  const save = useMutation(orpc.harnesses.setLimit.mutationOptions());
  const n = Number(value);
  const valid = Number.isInteger(n) && n >= 1 && n <= 100;
  const inputId = `limit-${limit.id}`;
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
      <span className="min-w-0">
        <span className="block truncate text-[15px] font-medium">{limit.name}</span>
        <span className="block text-[13px] text-muted">{t("limits.status", { working: limit.working, queued: limit.queued })}</span>
      </span>
      {manages ? (
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) save.mutate({ id: limit.id, maxWorking: n }, { onSuccess: () => setEditing(false) });
          }}
        >
          <label htmlFor={inputId} className="text-[13px] text-muted">
            {t("limits.atOnce")}
          </label>
          <Input
            id={inputId}
            type="number"
            min={1}
            max={100}
            value={value}
            onChange={(e) => {
              setEditing(true);
              setValue(e.target.value);
            }}
            aria-invalid={!valid}
            className="w-20"
          />
          <SaveButton mutation={save} variant="outline" disabled={!valid || n === limit.maxWorking}>
            {t("limits.save")}
          </SaveButton>
        </form>
      ) : (
        <span className="text-[13px] text-muted">{t("limits.max", { max: limit.maxWorking })}</span>
      )}
      {!valid && (
        <p role="alert" className="w-full text-[13px] text-danger">
          {t("checkpoint.range", { min: format.number(1), max: format.number(100) })}
        </p>
      )}
    </li>
  );
}

/**
 * How many sessions of each harness may work on a turn at once: set it from what the
 * subscription or key behind the harness allows. Past it, Jobs wait their turn, never dropped.
 */
export function HarnessLimits({ manages }: { manages: boolean }) {
  const { t } = useTranslation("harnesses");
  const limits = useQuery(orpc.harnesses.limits.queryOptions({ refetchInterval: 5000 }));
  if (!limits.data?.length) return null;
  return (
    <section aria-labelledby="harness-limits" className="mt-8">
      <h2 id="harness-limits" className="text-[17px] font-medium tracking-tight">
        {t("limits.title")}
      </h2>
      <p className="mb-3 text-[13px] text-muted">{t("limits.text")}</p>
      <List>
        {limits.data.map((l) => (
          // Someone else's Private one only its owner changes.
          <LimitRow key={l.id} limit={l} manages={ownersAlone(l) ? l.mine : manages} />
        ))}
      </List>
      {!manages && <p className="mt-3 text-[13px] text-muted">{t("managersChange")}</p>}
    </section>
  );
}
