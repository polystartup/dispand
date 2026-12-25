import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { answerPrompt, currentSubscription, promptAnswered, pushSupported, turnedOff, turnOnDevice } from "../../lib/push.ts";
import { notificationPermission } from "./NotificationsBell.tsx";

/** Said on the window once this browser is turned on from the prompt, with its device id: the Inbox's own section follows. */
export const PUSH_ON = "dispand-push-on";

/**
 * Asks once, in place, whether this device should tell its person when something needs them: on the setup card of work
 * that starts by itself, and at the top of the Inbox. Shown only where Turn on can work (a browser that can get pushes,
 * permission not refused, not on and not turned off here), until answered. The browser's own permission dialog follows
 * the press, never the page load.
 */
export function NotifyPrompt({ className }: { className?: string }) {
  const { t } = useTranslation("questions");
  // Read after hydration: the server can't know the browser's permission.
  const [shown, setShown] = useState(false);
  const [said, setSaid] = useState<"on" | "failed" | null>(null);
  useEffect(() => {
    const permission = notificationPermission();
    if (promptAnswered() || turnedOff() || !pushSupported() || (permission !== "default" && permission !== "granted")) return;
    void currentSubscription()
      .then((subscription) => setShown(subscription === null))
      .catch(() => undefined);
  }, []);
  if (!shown && said === null) return null;
  if (said === "on")
    return (
      <p role="status" className={`text-muted ${className ?? ""}`}>
        {t("prompt.on")}
      </p>
    );
  const turnOn = async () => {
    try {
      const { id } = await turnOnDevice();
      answerPrompt();
      setShown(false);
      setSaid(id ? "on" : null);
      if (id) window.dispatchEvent(new CustomEvent(PUSH_ON, { detail: id }));
    } catch {
      setSaid("failed");
    }
  };
  const later = () => {
    answerPrompt();
    setShown(false);
    setSaid(null);
  };
  return (
    <div role="group" aria-label={t("prompt.label")} className={`flex flex-wrap items-center gap-x-3 gap-y-2 ${className ?? ""}`}>
      <p className="min-w-0 flex-1 basis-60">{t("prompt.text")}</p>
      <div className="flex gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => void turnOn()}>
          {t("inbox.browser.turnOn")}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={later}>
          {t("prompt.later")}
        </Button>
      </div>
      {said === "failed" && (
        <p role="alert" className="basis-full text-danger">
          {t("inbox.browser.failed")}
        </p>
      )}
    </div>
  );
}
