import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { box } from "../settings/parts.tsx";
import { orpc } from "../../lib/api.ts";
import { localTimezone, timezones } from "../../lib/timezone.ts";
import { selectClass } from "../data/NewFieldPopover.tsx";
import { DeviceNotices } from "./DeviceNotices.tsx";

type Key = "waiting" | "jobFailed" | "note" | "push" | "email";

/**
 * Your profile › Notifications: what the person hears about (something waits for them, a Job of theirs failed, an agent left them a note, a morning summary) and how
 * (their devices, their e-mail where the install sends it). Each switch saves as it is flipped. Theirs in every workspace.
 */
export function NotificationSettings() {
  const { t } = useTranslation("shell");
  const queryClient = useQueryClient();
  const settings = useQuery(orpc.notifications.get.queryOptions());
  const devices = useQuery(orpc.push.list.queryOptions());
  const save = useMutation(
    orpc.notifications.update.mutationOptions({
      onSuccess: (data) => queryClient.setQueryData(orpc.notifications.get.queryKey(), (old) => old && { ...old, ...data }),
    }),
  );
  // What each switch shows and saves.
  const bound = (key: Key) => ({
    checked: settings.data?.[key] ?? false,
    disabled: !settings.data || save.isPending,
    onChange: (on: boolean) => save.mutate({ [key]: on }),
  });
  const waiting = bound("waiting");
  const jobFailed = bound("jobFailed");
  const note = bound("note");
  const push = bound("push");
  const email = bound("email");
  const mail = settings.data?.mail;
  const legend = "mb-1 text-[13px] font-medium text-muted";
  return (
    <section aria-labelledby="notifications" className="space-y-4">
      <div>
        <h2 id="notifications" className="text-[17px] font-semibold">
          {t("notifications.title")}
        </h2>
        <p className="text-[14px] text-muted">{t("notifications.intro")}</p>
      </div>
      {settings.error && (
        <p role="alert" className="text-[13px] text-danger">
          {t("notifications.loadFailed")}
        </p>
      )}
      <fieldset>
        <legend className={legend}>{t("notifications.when")}</legend>
        <Row label={t("notifications.waiting")} {...waiting} />
        <Row label={t("notifications.jobFailed")} {...jobFailed} />
        <Row label={t("notifications.note")} {...note} />
        <SummaryRow
          hour={settings.data?.summaryHour ?? null}
          zone={settings.data?.summaryTimeZone ?? null}
          disabled={!settings.data || save.isPending}
          onChange={(change, onSuccess) => save.mutate(change, { onSuccess })}
        />
      </fieldset>
      <fieldset>
        <legend className={legend}>{t("notifications.by")}</legend>
        <Row label={t("notifications.push")} {...push}>
          <div className="mt-2 space-y-3">
            {devices.data?.devices.length === 0 && <p className="text-[13px] text-muted">{t("notifications.noDevice")}</p>}
            <DeviceNotices />
          </div>
        </Row>
        {mail === "ready" && <Row label={t("notifications.email", { email: settings.data?.address })} {...email} />}
        {/* Where it can't reach the person, why, with what to do instead. */}
        {(mail === "noMail" || mail === "unverified") && <p className="py-2 text-[13px] text-muted">{t(`notifications.${mail}`)}</p>}
      </fieldset>
      <p role="status" className="text-[13px] text-muted">
        {save.isSuccess ? t("notifications.saved") : ""}
      </p>
      {save.error && (
        <p role="alert" className="text-[13px] text-danger">
          {t("notifications.failed")}
        </p>
      )}
    </section>
  );
}

/** One switch, its label first, with what belongs to it below. */
function Row({
  label,
  checked,
  disabled,
  onChange,
  children,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
  children?: ReactNode;
}) {
  return (
    <div className="py-1">
      <label className="flex min-h-11 cursor-pointer items-center justify-between gap-4 text-[15px]">
        <span>{label}</span>
        <Switch className={box.replace("mt-1 ", "")} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      </label>
      {children}
    </div>
  );
}

const HOURS = [5, 6, 7, 8, 9, 10, 11];

/**
 * The morning summary: its switch, its hour, and the time zone the hour is read in: this browser's when turned on, then
 * changed by the person only.
 */
function SummaryRow({
  hour,
  zone,
  disabled,
  onChange,
}: {
  hour: number | null;
  zone: string | null;
  disabled: boolean;
  onChange: (change: { summaryHour?: number | null; summaryTimeZone?: string }, onSaved?: () => void) => void;
}) {
  const { t } = useTranslation(["shell", "common"]);
  const id = useId();
  /** The zone picked in the open list, not saved yet; undefined while it is closed. */
  const [picked, setPicked] = useState<string>();
  const change = useRef<HTMLButtonElement>(null);
  const time = (h: number) => `${h}:00`;
  const at = hour ?? 8;
  const here = localTimezone();
  const link = "inline-flex min-h-11 items-center text-accent hover:underline";
  return (
    <div className="py-1">
      <div className="flex min-h-11 items-center justify-between gap-4 text-[15px]">
        <span className="flex flex-wrap items-center gap-x-2">
          <label htmlFor={id} className="cursor-pointer">
            {t("notifications.summary")}
          </label>
          {/* While it saves, never `disabled`, which would drop the focus: from the keyboard, each arrow on the closed list saves. */}
          <select
            aria-label={t("notifications.summaryHour")}
            className={selectClass.replace("w-full", "w-auto")}
            value={at}
            disabled={hour === null}
            aria-disabled={disabled}
            onChange={(e) => {
              if (!disabled) onChange({ summaryHour: Number(e.target.value), summaryTimeZone: zone ?? here });
            }}
          >
            {HOURS.map((h) => (
              <option key={h} value={h}>
                {time(h)}
              </option>
            ))}
          </select>
        </span>
        <Switch
          id={id}
          aria-label={t("notifications.summaryNamed", { time: time(at) })}
          className={box.replace("mt-1 ", "")}
          checked={hour !== null}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked ? { summaryHour: at, summaryTimeZone: here } : { summaryHour: null })}
        />
      </div>
      {hour !== null && zone && (
        <div className="text-[13px] text-muted">
          <p className="flex flex-wrap items-center gap-x-1.5">
            <span>{t("notifications.summaryAt", { time: time(hour), zone })}</span>
            <span aria-hidden>·</span>
            <button
              ref={change}
              type="button"
              aria-expanded={picked !== undefined}
              className={link}
              onClick={() => setPicked(picked === undefined ? zone : undefined)}
            >
              {t("notifications.changeZone")}
            </button>
          </p>
          {picked !== undefined && (
            <div className="flex flex-wrap items-center gap-2">
              {/* Saved by the button only: from the keyboard, each arrow or letter on the closed list is a change. */}
              <select
                aria-label={t("notifications.zone")}
                className={`${selectClass} max-w-xs text-fg`}
                value={picked}
                onChange={(e) => setPicked(e.target.value)}
              >
                {timezones(zone).map((z) => (
                  <option key={z}>{z}</option>
                ))}
              </select>
              {/* Never `disabled`, which would drop the focus while it saves. */}
              <Button
                type="button"
                variant="outline"
                aria-disabled={disabled}
                onClick={() => {
                  if (disabled) return;
                  onChange({ summaryTimeZone: picked }, () => {
                    setPicked(undefined);
                    change.current?.focus();
                  });
                }}
              >
                {t("common:actions.save")}
              </Button>
            </div>
          )}
          {zone !== here && (
            <p className="flex flex-wrap items-center gap-x-1.5">
              <span>{t("notifications.browserZone", { zone: here })}</span>
              <button
                type="button"
                disabled={disabled}
                className={link}
                onClick={() =>
                  onChange({ summaryTimeZone: here }, () => {
                    setPicked(undefined);
                    change.current?.focus();
                  })
                }
              >
                {t("notifications.useZone")}
              </button>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
