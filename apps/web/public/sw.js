// Dispand's service worker: shows the Web Push the server sends for new Inbox items
// (`packages/domain/src/push/sender.ts`). The payload is `{ text, count, itemId, waiting, tag? }`: a sentence
// naming the agent and the item's kind, already in the person's language, the newest item's id, and how
// many items wait, for the app icon's badge. A morning summary's is `{ kind: "summary", text, itemId }`, `itemId` its workspace.

self.addEventListener("push", (event) => {
  const { kind, text, itemId, waiting, tag } = event.data ? event.data.json() : {};
  if (!text) return;
  // The badge, where the browser has one (a Home Screen or installed app), unless the app is on screen: its live Inbox count
  // (`NotificationsBell.tsx`) counts failures and setups too, and is newer. A failure still shows the push.
  if (typeof waiting === "number" && "setAppBadge" in self.navigator) {
    event.waitUntil(
      self.clients
        .matchAll({ type: "window", includeUncontrolled: true })
        .then(
          (open) => open.some((c) => c.visibilityState === "visible") || (waiting > 0 ? self.navigator.setAppBadge(waiting) : self.navigator.clearAppBadge()),
        )
        .catch(() => {}),
    );
  }
  // Every push shows, a focused window or not: Safari revokes a subscription whose push showed
  // nothing. An open tab stays quiet while its browser gets pushes (`NotificationsBell.tsx`).
  // A failure or a note has its own tag: it never replaces an Approval's alert still unread. A summary, one per
  // workspace, never takes the place of an item's alert either.
  const shown = kind === "summary" ? `dispand-summary-${itemId}` : tag || "dispand-inbox";
  const data = kind === "summary" ? { kind, itemId } : { itemId };
  event.waitUntil(self.registration.showNotification("Dispand", { body: text, tag: shown, data }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { kind, itemId } = event.notification.data || {};
  if (kind === "summary") return event.waitUntil(self.clients.openWindow(`/summary?w=${encodeURIComponent(itemId)}`));
  event.waitUntil(self.clients.openWindow(itemId ? `/inbox?item=${encodeURIComponent(itemId)}` : "/inbox"));
});
