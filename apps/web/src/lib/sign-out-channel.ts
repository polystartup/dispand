export const CHANNEL = "dispand-sign-out";

/** Tells the other tabs of this browser that the person signed out: what they still show is no one's to read. */
export function announceSignOut(): void {
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(null);
    channel.close();
  } catch {
    // No BroadcastChannel (an old browser): the other tabs keep their screen until the next call is refused.
  }
}
