import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { forgetHandover } from "./handover-notice.ts";
import { announceProviderSignIn, CHANNEL } from "./sign-out-channel.ts";

/** Forgets the old session on a change in another tab. Hide the signed-in screen while checking a replacement session. */
export function useSessionChange(): boolean {
  const [replaced, setReplaced] = useState(false);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    // Before this page listens: its own message would send it away too.
    announceProviderSignIn();
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = async (event) => {
      if (event.data === "signed-in") {
        // Hide the old viewer's screen before requesting a fresh document under the new cookie.
        setReplaced(true);
        queryClient.clear();
        forgetHandover();
        // Leaving after a sign-out never asks, even with backup codes on the page.
        await navigate({ to: "/login", reloadDocument: true, replace: true, ignoreBlocker: true });
        return;
      }
      // Without this tab's workspace: signing in from here opens the one they signed out from, too.
      await navigate({ to: "/login", search: { w: undefined }, ignoreBlocker: true });
      queryClient.clear();
      forgetHandover();
    };
    return () => channel.close();
  }, [navigate, queryClient]);
  return replaced;
}
