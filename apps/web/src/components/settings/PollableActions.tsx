import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { orpc } from "../../lib/api.ts";

/**
 * Which of a tool's actions a poll may read: the owner's choice, defaulting to what
 * the server marks read-only; an action an agent must ask before using is never polled, and says why.
 */
export function PollableActions({ toolId }: { toolId: string }) {
  const { t } = useTranslation("tools");
  const { list } = useFormat();
  const queryClient = useQueryClient();
  const actions = useQuery(orpc.tools.pollable.queryOptions({ input: { id: toolId } }));
  const save = useMutation(
    orpc.tools.setPollable.mutationOptions({ onSuccess: (data) => queryClient.setQueryData(orpc.tools.pollable.queryKey({ input: { id: toolId } }), data) }),
  );
  if (!actions.data?.length) return null;
  return (
    <section aria-labelledby="tool-pollable" className="space-y-2">
      <h2 id="tool-pollable" className="text-[15px] font-medium">
        {t("pollable.title")}
      </h2>
      <p className="text-[13px] text-muted">{t("pollable.text")}</p>
      <ul className="space-y-0.5 rounded-xl bg-stripe p-1">
        {actions.data.map((a) => (
          <li key={a.name} className="px-4 py-2.5">
            <label className="flex items-center gap-2 text-[13.5px]">
              <input
                type="checkbox"
                checked={a.allowed}
                disabled={save.isPending || a.disabled}
                onChange={(e) => save.mutate({ id: toolId, action: a.name, allowed: e.target.checked })}
                className="size-4 accent-[var(--color-accent)]"
              />
              <span className="font-mono">{a.name}</span>
              {a.readOnly && <span className="text-[12px] text-faint">{t("pollable.readOnly")}</span>}
            </label>
            {a.disabled && <p className="mt-1 pl-6 text-[12px] text-muted">{t("pollable.disabled")}</p>}
            {!a.disabled && a.allowed && a.askedBy.length > 0 && (
              <p className="mt-1 pl-6 text-[12px] text-danger">{t("pollable.asked", { agents: list(a.askedBy) })}</p>
            )}
            {/* Allowed, enabled and unasked, yet not polled: a tool of private accounts, whose polls only read. */}
            {!a.disabled && a.allowed && !a.askedBy.length && !a.pollable && <p className="mt-1 pl-6 text-[12px] text-danger">{t("pollable.onlyReads")}</p>}
          </li>
        ))}
      </ul>
      {save.error && (
        <p role="alert" className="text-[13px] text-danger">
          {save.error.message}
        </p>
      )}
    </section>
  );
}
