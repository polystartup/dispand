import { api } from "./api.ts";
import { detectLanguage } from "./i18n.ts";

// Web Push on this browser (`public/sw.js`, `packages/domain/src/push/`): what the Inbox's opt-in
// turns on, and Turn off or signing out turns off.

/** Whether this browser can get pushes with no Dispand tab open (a secure context with a service worker). */
export function pushSupported(): boolean {
  try {
    return window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window;
  } catch {
    return false;
  }
}

/**
 * Safari on an iPhone or iPad outside the Home Screen app, where it gets no notifications: `navigator.standalone`
 * exists only there, and is true only in the app.
 */
export function iosOutsideHomeScreen(): boolean {
  try {
    // Over plain http the app gets none either: the page says it needs HTTPS instead.
    return window.isSecureContext && (navigator as Navigator & { standalone?: boolean }).standalone === false;
  } catch {
    return false;
  }
}

// Turned off here (or removed from the list): the open tab stops alerting by itself too, until Turned on again.
const OFF = "dispand-push-off";

/** Whether the person turned notifications off in this browser, so an open tab mustn't alert either (`NotificationsBell.tsx`). */
export function turnedOff(): boolean {
  try {
    return localStorage.getItem(OFF) === "1";
  } catch {
    return false;
  }
}

function setTurnedOff(off: boolean) {
  try {
    if (off) localStorage.setItem(OFF, "1");
    else localStorage.removeItem(OFF);
  } catch {
    // Storage refused: only the open tab's own alert is at stake.
  }
}

/** This browser's push subscription, if it has one. */
export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/** The server's key, as `pushManager.subscribe` takes it. */
function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64url.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

/**
 * Subscribes this browser (notification permission already granted) and tells the server, with
 * the language the browser shows: again for a browser already subscribed, so its language stays current. Answers
 * its device id.
 */
export async function subscribeDevice(): Promise<string | null> {
  const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;
  const known = await registration.pushManager.getSubscription();
  const subscription =
    known ?? (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes((await api.push.list()).publicKey) }));
  const { endpoint, keys } = subscription.toJSON();
  try {
    const { id } = await api.push.subscribe({
      endpoint: endpoint!,
      keys: { p256dh: keys!.p256dh!, auth: keys!.auth! },
      language: detectLanguage(navigator.languages),
    });
    // On again only once the server has it: a failed Turn on keeps a Turn off.
    if (id) setTurnedOff(false);
    return id;
  } catch (err) {
    // A new one the server never got: no push comes, so the open tab must keep alerting (it stays quiet
    // while subscribed). One the server already has stays: a refresh that failed changes nothing.
    if (!known) await subscription.unsubscribe().catch(() => {});
    throw err;
  }
}

/**
 * As the Inbox opens, a subscribed browser refreshes its language, and learns its device id. A browser removed
 * from the list (on another device) drops its subscription instead of adding itself back: null.
 */
export async function refreshDevice(subscription: PushSubscription): Promise<string | null> {
  const { endpoint, keys } = subscription.toJSON();
  const { id } = await api.push.refresh({
    endpoint: endpoint!,
    keys: { p256dh: keys!.p256dh!, auth: keys!.auth! },
    language: detectLanguage(navigator.languages),
  });
  if (!id) {
    setTurnedOff(true);
    showBadge(0);
    await subscription.unsubscribe().catch(() => {});
  }
  return id;
}

/** Turn off, for this browser: the server forgets it first, so a failure leaves it on and says so. */
export async function turnOffDevice(): Promise<void> {
  const subscription = await currentSubscription();
  if (!subscription) return;
  await api.push.unsubscribe({ endpoint: subscription.endpoint });
  setTurnedOff(true);
  showBadge(0);
  await subscription.unsubscribe().catch(() => {});
}

/**
 * The app icon's badge (Home Screen app, installed app): how many items wait, cleared at 0. Shown only where the person allowed
 * notifications and didn't turn them off here: outside the app, it is one. Browsers without badges ignore it.
 */
export function showBadge(count: number): void {
  try {
    if (count > 0 && (turnedOff() || !("Notification" in window) || Notification.permission !== "granted")) return;
    if (!("setAppBadge" in navigator)) return;
    void (count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(() => {});
  } catch {
    // A browser that refuses: the Inbox still counts.
  }
}

/**
 * Turn on, from a press: the browser asks for its permission, then this browser is subscribed. Gives the permission and
 * the device id (null when it isn't on: refused, or a browser that can't get pushes).
 */
export async function turnOnDevice(): Promise<{ permission: NotificationPermission; id: string | null }> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted" || !pushSupported()) return { permission, id: null };
  const id = await subscribeDevice();
  // The server took it for another person's browser (a shared browser): not on for this one.
  if (!id) throw new Error("not registered");
  return { permission, id };
}

// Asked once whether this device should tell its person, on the setup card or at the top of the Inbox: answered either way, not again.
const ASKED = "dispand-push-asked";

export function promptAnswered(): boolean {
  try {
    return localStorage.getItem(ASKED) === "1";
  } catch {
    return true;
  }
}

export function answerPrompt() {
  try {
    localStorage.setItem(ASKED, "1");
  } catch {
    // Storage refused: the prompt may show again, nothing else.
  }
}

/** Signing out: the server forgets this browser, then the browser drops its subscription. Never blocks signing out. */
export async function unsubscribeDevice(): Promise<void> {
  // The next person on this device never sees the last one's count.
  showBadge(0);
  try {
    const subscription = await currentSubscription();
    if (!subscription) return;
    await api.push.unsubscribe({ endpoint: subscription.endpoint }).catch(() => {});
    await subscription.unsubscribe();
  } catch {
    // Nothing to undo on this browser.
  }
}
