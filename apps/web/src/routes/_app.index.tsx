import { createFileRoute, redirect } from "@tanstack/react-router";
import { NEW_CONVERSATION } from "../lib/chat-sessions-context.ts";

/** The app opens on a new conversation; until the workspace has a Stem, that page is where it is made. */
export const Route = createFileRoute("/_app/")({
  beforeLoad: () => {
    throw redirect({ to: "/assistant", search: { run: NEW_CONVERSATION }, replace: true });
  },
});
