import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Switch } from "@/components/ui/switch";
import { box } from "../settings/parts.tsx";
import { orpc } from "../../lib/api.ts";
import { DeviceNotices } from "./DeviceNotices.tsx";

type Key = "waiting" | "jobFailed" | "note" | "push" | "email";

/**
 * Your profile › Notifications: what the person hears about (something waits for them, a Job of theirs failed, an agent left them a note) and how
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
