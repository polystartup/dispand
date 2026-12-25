import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { DropWaiting } from "../agents/DropWaiting.tsx";
import { refreshPluginWork } from "./plugin-work.ts";

/** A value as plain text: a text as it is, anything else as JSON. */
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));

/**
 * On a plugin's agent, tool, trigger or skill (its files): each field an update changed that the owner had changed
 * too and handed to Stem. Stem is looking; or its merged value waits for the owner's answer in
 * the update's Approval, in the Inbox, linked from here; or the field is theirs to decide again, with the three choices of the update's screen.
 */
export function StemMarks({
  kind,
  id,
  labels,
  drops,
  onTaken,
}: {
  kind: "agent" | "tool" | "trigger" | "skill_file";
  id: string;
  labels: Record<string, string>;
  /** How many items wait on a trigger on hold when the field taking this value may drop them; undefined when it drops none. */
  drops?: (field: string, value: unknown) => number | undefined;
  /** `field` took the plugin's value, which its form shows from now on. */ onTaken: (field: string) => void;
}) {
  const { t } = useTranslation("agents");
  const { t: tm } = useTranslation("messages");
  const assistant = tm("agent.assistant.name");
  const queryClient = useQueryClient();
  // While Stem is looking, or its Approval isn't in the Inbox yet, asked again until it is done.
  const conflicts = useQuery({
    ...orpc.plugins.conflicts.queryOptions({ input: { kind, id } }),
    refetchInterval: (q) => (q.state.data?.some((c) => c.status === "stem" || (c.status === "approval" && !c.approvalId)) ? 3000 : false),
  });
  const resolve = useMutation(
    orpc.plugins.resolveConflict.mutationOptions({
      onError: () => refreshPluginWork(queryClient),
    }),
  );
  // The conflict whose plugin's value drops what waits, asked about first.
  const [asking, setAsking] = useState<string | null>(null);
  if (!conflicts.data?.length) return null;
  const busy = resolve.isPending;
  type Conflict = (typeof conflicts.data)[number];
  const choose = (c: Conflict, choice: "mine" | "plugin" | "stem") => {
    const expected = choice === "plugin" ? drops?.(c.field, c.next) : undefined;
    // The saved element first (the mutation read it again), then its form takes the field from it. The other choices leave the field as it is.
    resolve.mutate(
      { id: c.id, choice, reviewed: c.reviewed, ...(expected === undefined ? {} : { expected }) },
      {
        onSuccess: () => {
          setAsking(null);
          if (choice === "plugin") onTaken(c.field);
        },
      },
    );
  };
  const asked = conflicts.data.find((c) => c.id === asking && c.status === "open");
  return (
    <ul aria-label={t("stem.label")} className="space-y-2 text-[13px]">
      {conflicts.data.map((c) => {
        // A skill's file is named by its path.
        const label = labels[c.field] ?? c.field.replace(/^file:/, "");
        return (
          <li key={c.id} className="space-y-1 rounded-xl bg-stripe p-3">
            <p>
              <span className="font-medium text-fg">{label}</span>{" "}
              <span className="text-muted">
                {c.status === "stem"
                  ? t("stem.looking", { assistant })
                  : c.status === "approval"
                    ? t(c.approvalId ? "stem.approval" : "stem.approvalSoon", { assistant })
                    : t("stem.open")}
              </span>
            </p>
            {/* Stem's value is answered in the update's one Approval, in the Inbox, once its Job ended. */}
            {c.status === "approval" && c.approvalId && (
              <Link to="/inbox" search={{ item: c.approvalId }} className="text-accent hover:underline">
                {t("stem.openApproval")}
              </Link>
            )}
            {c.status === "open" && (
              <>
                <details>
                  <summary className="cursor-pointer text-muted">{t("stem.compare")}</summary>
                  <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-hover p-2 text-[12px]">{shown(c.mine)}</pre>
                  <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-hover p-2 text-[12px]">{shown(c.next)}</pre>
                </details>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => choose(c, "mine")}>
                    {t("stem.keepMine")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => (drops?.(c.field, c.next) ? setAsking(c.id) : choose(c, "plugin"))}
                  >
                    {t("stem.takePlugin")}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => choose(c, "stem")}>
                    {t("stem.delegate", { assistant })}
                  </Button>
                </div>
              </>
            )}
          </li>
        );
      })}
      {resolve.error && !asked && (
        <li role="alert" className="text-danger">
          {refusal(resolve.error, t("stem.failed"))}
        </li>
      )}
      {asked && (
        <DropWaiting
          count={drops?.(asked.field, asked.next) ?? 0}
          error={resolve.error ? refusal(resolve.error, t("stem.failed")) : undefined}
          busy={busy}
          onKeep={() => {
            setAsking(null);
            resolve.reset();
          }}
          onConfirm={() => choose(asked, "plugin")}
        />
      )}
    </ul>
  );
}
