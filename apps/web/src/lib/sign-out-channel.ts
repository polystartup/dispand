export const CHANNEL = "dispand-sign-out";

/** A successful sign-in can replace the cookie used by an already signed-in tab, just as a sign-out ends it. */
export function announceSessionChange(change: "signed-in" | "signed-out"): void {
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(change);
    channel.close();
  } catch {
    // No BroadcastChannel (an old browser): the other tabs keep their screen until the next call is refused.
  }
}
