export const CHANNEL = "dispand-sign-out";
/** This tab left for a provider's sign-in. In its storage, not in the address it comes back to: a link can't pretend it. */
const LEFT = "dispand-provider-sign-in";

/** A successful sign-in can replace the cookie used by an already signed-in tab, just as a sign-out ends it. */
export function announceSessionChange(change: "signed-in" | "signed-out"): void {
  forgetProviderSignIn();
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(change);
    channel.close();
  } catch {
    // No BroadcastChannel (an old browser): the other tabs keep their screen until the next call is refused.
  }
}

/** Notes that this tab leaves for a provider, whose sign-in ends on another page load: `announceProviderSignIn` tells the other tabs there. */
export function noteProviderSignIn(): void {
  try {
    sessionStorage.setItem(LEFT, "1");
  } catch {
    // No storage: the other tabs keep their screen until the next call is refused.
  }
}

/** The provider sign-in this tab left for didn't start, or was given up. */
export function forgetProviderSignIn(): void {
  try {
    sessionStorage.removeItem(LEFT);
  } catch {
    // No storage: nothing was noted.
  }
}

/** On a signed-in page: tells the other tabs, once, when this one is back from a provider. */
export function announceProviderSignIn(): void {
  try {
    if (!sessionStorage.getItem(LEFT)) return;
  } catch {
    return;
  }
  announceSessionChange("signed-in");
}
