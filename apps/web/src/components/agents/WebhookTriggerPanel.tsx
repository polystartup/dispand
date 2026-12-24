import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useStored } from "@/lib/message";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { FormField } from "../settings/parts.tsx";
import { waitsForBudget } from "../settings/AgentSpending.tsx";
import { type EventList, type Filtered, FilteredEvents, WebhookEvents } from "./WebhookEvents.tsx";
import { type SignaturePreset, WebhookSignature } from "./WebhookSignature.tsx";

export type Delivery = { itemId: string; at: Date; status: string; bytes?: number; runId?: string; message?: string };

/** Whether `host` can't be reached from the internet: a local name or a private address. */
export function privateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".internal")) return true;
  if (/^(10|127)\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\./.test(h)) return true;
  if (h.includes(":")) return h === "::1" || /^f[cd]|^fe80/.test(h);
  // A name without a dot is a machine's name on its network.
  return !h.includes(".");
}

/** The trigger's id, copyable: the read API finds a Job by this id plus an Idempotency-Key. */
function TriggerId({ id }: Readonly<{ id: string }>) {
  const { t } = useTranslation("agents");
  const field = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState<"idCopied" | "idManual" | null>(null);
  return (
    <>
      <p className="text-[13px] font-medium text-muted">{t("webhook.triggerId")}</p>
      <div className="flex gap-2">
        <Input ref={field} aria-label={t("webhook.triggerId")} readOnly value={id} className="font-mono text-[13px]" onFocus={(e) => e.target.select()} />
        <Button
          type="button"
          variant="outline"
          aria-label={t("webhook.copyId")}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(id);
              setCopied("idCopied");
            } catch {
              field.current?.select();
              setCopied("idManual");
            }
          }}
        >
          {t("webhook.copy")}
        </Button>
      </div>
      <p role="status" className="text-[13px] text-muted">
        {copied && t(`webhook.${copied}`)}
      </p>
    </>
  );
}

/**
 * A webhook trigger's settings: how many Jobs an hour at most; once it exists, its URL (shown once, when made or
 * replaced, then only when it was made), its event list (`events`, whose typed text the sheet holds) and its latest
 * deliveries, never what they held, then those the list filtered. `makeNow`: a trigger just
 * created gets its URL at once.
 */
export function WebhookTriggerPanel({
  trigger,
  rateCap,
  onRateCap,
  makeNow = false,
  events,
}: {
  trigger?: {
    id: string;
    heldAt?: Date | null;
    webhookUrlAt?: Date | null;
    webhookSignature?: SignaturePreset | null;
    lastDeliveries?: Delivery[];
    webhookFiltered?: Filtered[];
  };
  rateCap: number;
  onRateCap: (cap: number) => void;
  makeNow?: boolean;
  events: EventList;
}) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const queryClient = useQueryClient();
  const [url, setUrl] = useState<string | null>(null);
  // Null until it is first asked, so its button takes the focus back but never as the sheet opens.
  const [confirming, setConfirming] = useState<boolean | null>(null);
  const [copied, setCopied] = useState<"copied" | "manual" | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const replace = useMutation(
    orpc.triggers.replaceUrl.mutationOptions({
      onSuccess: ({ path }) => {
        setUrl(new URL(path, window.location.origin).href);
        setConfirming(null);
        setCopied(null);
        void queryClient.invalidateQueries({ queryKey: orpc.triggers.key() });
      },
    }),
  );
  const made = useRef(false);
  useEffect(() => {
    if (makeNow && trigger && !made.current) {
      made.current = true;
      replace.mutate({ id: trigger.id });
    }
  }, [makeNow, trigger, replace]);
  useEffect(() => {
    if (url) field.current?.select();
  }, [url]);
  const when = (date: Date) => format.dateTime(date, { dateStyle: "short", timeStyle: "short" });

  return (
    <>
      <FormField label={t("poll.cap")} htmlFor="trigger-rate-cap" hint={t("webhook.capHint")}>
        <Input id="trigger-rate-cap" type="number" min={1} max={1000} value={rateCap} onChange={(e) => onRateCap(Number(e.target.value))} />
      </FormField>
      {!trigger ? (
        <p className="text-[13px] text-muted">{t("webhook.madeOnCreate")}</p>
      ) : (
        <div className="grid gap-2">
          <TriggerId id={trigger.id} />
          <p className="text-[13px] font-medium text-muted">{t("webhook.url")}</p>
          {url ? (
            <>
              <div className="flex gap-2">
                <Input ref={field} aria-label={t("webhook.url")} readOnly value={url} className="font-mono text-[13px]" onFocus={(e) => e.target.select()} />
                <Button
                  type="button"
                  variant="outline"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(url);
                      setCopied("copied");
                    } catch {
                      field.current?.select();
                      setCopied("manual");
                    }
                  }}
                >
                  {t("webhook.copy")}
                </Button>
              </div>
              <p role="status" className="text-[13px] text-muted">
                {copied && t(`webhook.${copied}`)}
              </p>
              <p className="text-[13px]">{t("webhook.once")}</p>
              <p className="text-[13px] text-muted">{t("webhook.try")}</p>
              <pre className="overflow-x-auto rounded-lg bg-active p-2 font-mono text-[12px]">
                {`curl -X POST -H 'Content-Type: application/json' -d '{"hello":"world"}' ${url}`}
              </pre>
            </>
          ) : (
            <p className="text-[14px]">{trigger.webhookUrlAt ? t("webhook.madeAt", { when: when(trigger.webhookUrlAt) }) : t("webhook.none")}</p>
          )}
          {privateHost(window.location.hostname) && <p className="text-[13px] text-muted">{t("webhook.notPublic")}</p>}
          {confirming ? (
            <ReplaceUrl pending={replace.isPending} onReplace={() => replace.mutate({ id: trigger.id })} onKeep={() => setConfirming(false)} />
          ) : (
            !replace.isPending && (
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => (trigger.webhookUrlAt || url ? setConfirming(true) : replace.mutate({ id: trigger.id }))}
                  // eslint-disable-next-line jsx-a11y/no-autofocus -- the question closed: the focus comes back to its button
                  autoFocus={confirming === false}
                >
                  {trigger.webhookUrlAt || url ? t("webhook.replace") : t("webhook.make")}
                </Button>
              </div>
            )
          )}
          {replace.error && (
            <p role="alert" className="text-[13px] text-danger">
              {replace.error.message}
            </p>
          )}
          <WebhookSignature triggerId={trigger.id} preset={trigger.webhookSignature ?? null} />
          <WebhookEvents preset={trigger.webhookSignature ?? null} events={events} />
          <LatestDeliveries deliveries={trigger.lastDeliveries ?? []} held={!!trigger.heldAt} />
          <FilteredEvents filtered={trigger.webhookFiltered ?? []} listed={events.saved.length > 0} />
        </div>
      )}
    </>
  );
}

/** What each of the latest deliveries did: when, how big, never what it held. */
function LatestDeliveries({ deliveries, held }: { deliveries: Delivery[]; held: boolean }) {
  const { t } = useTranslation("agents");
  const format = useFormat();
  const stored = useStored();
  const when = (date: Date) => format.dateTime(date, { dateStyle: "short", timeStyle: "short" });
  const deliveryText = (d: Delivery): string => {
    if (d.status === "deferred" && held) return t("poll.item.onHold");
    if (d.status === "deferred" && waitsForBudget(d.message)) return stored(d.message) ?? t("poll.item.deferred");
    const status = t(`poll.item.${d.status}` as never, { defaultValue: d.status });
    return d.message && d.status !== "deferred" ? t("poll.item.withMessage", { status, message: stored(d.message) }) : status;
  };
  return (
    <>
      <p className="mt-2 text-[13px] font-medium text-muted">{t("webhook.latest")}</p>
      {deliveries.length === 0 ? (
        <p className="text-[13px] text-muted">{t("webhook.noDelivery")}</p>
      ) : (
        <ul aria-label={t("webhook.latest")} className="space-y-1 text-[13px]">
          {deliveries.map((d) => (
            <li key={d.itemId} className="flex flex-wrap justify-between gap-x-3">
              <span className="text-muted">
                {when(d.at)}
                {d.bytes !== undefined && ` · ${format.size(d.bytes)}`}
              </span>
              {d.status === "started" && d.runId ? (
                <a href={`/settings/workflows/runs/${d.runId}`}>{t("poll.item.started")}</a>
              ) : (
                <span className={d.status === "deferred" ? undefined : "text-danger"}>{deliveryText(d)}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** Asks before the URL is replaced: the old one stops working. */
function ReplaceUrl({ pending, onReplace, onKeep }: { pending: boolean; onReplace: () => void; onKeep: () => void }) {
  const { t } = useTranslation("agents");
  return (
    <div className="grid gap-2 rounded-lg border p-3">
      <p className="text-[13px]">{t("webhook.replaceConfirm")}</p>
      <div className="flex gap-2">
        <Button type="button" variant="outline" className="text-danger" disabled={pending} onClick={onReplace}>
          {t("webhook.replace")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          onClick={onKeep}
          // eslint-disable-next-line jsx-a11y/no-autofocus -- the question replaces the button that had the focus
          autoFocus
        >
          {t("webhook.keep")}
        </Button>
      </div>
    </div>
  );
}
