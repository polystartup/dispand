import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState, useSyncExternalStore } from "react";
import { z } from "zod";
import { ProviderReturn, Recipient, type Returned } from "./-invitation.tsx";

export const Route = createFileRoute("/invitation")({
  validateSearch: z.object({
    // What an identity provider's round trip comes back with: our id for it, and an error code when refused.
    provider: z.string().max(100).optional().catch(undefined),
    error: z.string().max(200).optional().catch(undefined),
  }),
  component: Invitation,
});

function subscribe(notify: () => void) {
  window.addEventListener("hashchange", notify);
  return () => window.removeEventListener("hashchange", notify);
}

function Invitation() {
  const { user, enrollsAccounts, providers } = Route.useRouteContext().auth;
  const { provider, error } = Route.useSearch();
  const navigate = useNavigate();
  const [returned, setReturned] = useState<Returned>();
  const email = user?.email ?? null;
  const token = useSyncExternalStore(
    subscribe,
    () => window.location.hash.slice(1),
    () => null,
  );
  // The address goes back to the invitation's own link, so a reload or a bookmark is that link again.
  if (provider)
    return (
      <ProviderReturn
        error={error}
        onReturn={(step) => {
          setReturned(step);
          void navigate({ to: "/invitation", search: {}, hash: step.token, replace: true });
        }}
      />
    );
  // The invitation stays in the fragment across sign-in. Only the browser sends it to the RPC.
  return (
    <Recipient
      key={token}
      token={token}
      email={email}
      enrollsAccounts={enrollsAccounts}
      providers={providers}
      returned={returned?.token === token ? returned : undefined}
      refresh={() => window.location.reload()}
    />
  );
}
