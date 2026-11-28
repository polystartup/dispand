import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { forgetHandover } from "./handover-notice.ts";

const CHANNEL = "dispand-sign-out";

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

/** While mounted, leaves for the sign-in page and forgets what the page held when a sign-out is announced (by another tab, or this one). */
export function useSignedOutElsewhere(): void {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = async () => {
      await navigate({ to: "/login" });
      queryClient.clear();
      forgetHandover();
    };
    return () => channel.close();
  }, [navigate, queryClient]);
}
