import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { currentSubscription, iosOutsideHomeScreen, pushSupported, refreshDevice, turnOffDevice, turnOnDevice } from "../../lib/push.ts";
import { notificationPermission } from "./NotificationsBell.tsx";
import { PUSH_ON } from "./NotifyPrompt.tsx";

/** Where this browser is: not able, an iPhone outside its Home Screen app, blocked, not on yet (`default`, `off`: allowed but not subscribed), or on. */
type OptIn = ReturnType<typeof notificationPermission> | "off" | "ios";

/**
 * In Your profile, under "Notifications on my devices". Opt-in: the browser asks only when the owner clicks, and nothing here is needed for the app.
 * Turned on, this browser is subscribed to Web Push, so what agents wait on reaches it with no tab open.
 * Below, each device that gets them, to remove one (a lost phone) from any browser.
 */
export function DeviceNotices() {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const devices = useQuery(orpc.push.list.queryOptions());
  // Read after hydration: the server can't know the browser's permission.
  const [state, setState] = useState<OptIn | null>(null);
  // This browser's device in the list, once it said so.
  const [mine, setMine] = useState<string | null>(null);
  const [failed, setFailed] = useState<"on" | "action" | null>(null);
  useEffect(() => {
    const permission = notificationPermission();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (permission === "unsupported" && iosOutsideHomeScreen()) return setState("ios");
    if (permission !== "granted" || !pushSupported()) return setState(permission);
    // Subscribed: said again, so the server has its current language. Removed from the list, or signed out since: off.
    void currentSubscription()
      .then(async (subscription) => {
        const id = subscription ? await refreshDevice(subscription) : null;
        setMine(id);
        setState(id ? "granted" : "off");
      })
      .catch(() => setState("off"));
  }, []);
  // Turned on from the prompt at the top of this page (`NotifyPrompt`): on here too, with this browser in the list.
  const { refetch } = devices;
  useEffect(() => {
    const on = (e: Event) => {
      setMine((e as CustomEvent<string>).detail);
      setState("granted");
      void refetch();
    };
    window.addEventListener(PUSH_ON, on);
    return () => window.removeEventListener(PUSH_ON, on);
  }, [refetch]);
  if (state === null) return null;
  const turnOn = async () => {
    setFailed(null);
    try {
      const { permission, id } = await turnOnDevice();
      if (id) setMine(id);
      setState(permission);
      void devices.refetch();
    } catch {
      setFailed("on");
    }
  };
  // Removing this browser's own row is turning it off: its subscription goes too.
  const remove = async (id: string | null) => {
    setFailed(null);
    try {
      if (id === null || id === mine) {
        await turnOffDevice();
        setMine(null);
        setState("off");
      } else {
        await api.push.remove({ id });
      }
      void devices.refetch();
    } catch {
      setFailed("action");
    }
  };
  const list = devices.data?.devices ?? [];
  if ((state === "unsupported" || state === "ios") && list.length === 0) {
    return <p className="text-[13px] text-faint">{t(`inbox.browser.${state}`)}</p>;
  }
  return (
    <section aria-labelledby="profile-browser" className="rounded-3xl bg-paper px-5 py-4 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h3 id="profile-browser" className="text-[15px] font-medium">
            {t("inbox.browser.title")}
          </h3>
          <p className="text-[13px] text-muted">{t(`inbox.browser.${state === "off" ? "default" : state}`)}</p>
        </div>
        {(state === "default" || state === "off") && (
          <Button variant="outline" onClick={() => void turnOn()}>
            {t("inbox.browser.turnOn")}
          </Button>
        )}
        {state === "granted" && mine && (
          <Button variant="outline" onClick={() => void remove(null)}>
            {t("inbox.browser.turnOff")}
          </Button>
        )}
      </div>
      {failed && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {t(failed === "on" ? "inbox.browser.failed" : "inbox.browser.actionFailed")}
        </p>
      )}
      {list.length > 0 && (
        <>
          <h4 className="mt-4 mb-2 text-[13px] font-medium text-muted">{t("inbox.browser.devices")}</h4>
          <ul className="flex flex-col gap-2">
            {list.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-2 text-[14px]">
                <span className="min-w-0">
                  {t("inbox.browser.device", { device: d.label, date: format.date(d.createdAt) })}
                  {d.id === mine && <span className="ml-2 rounded-full bg-soft px-2 py-0.5 text-[12px] text-muted">{t("inbox.browser.thisBrowser")}</span>}
                </span>
                <Button variant="ghost" aria-label={t("inbox.browser.removeLabel", { device: d.label })} onClick={() => void remove(d.id)}>
                  {t("inbox.browser.remove")}
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
