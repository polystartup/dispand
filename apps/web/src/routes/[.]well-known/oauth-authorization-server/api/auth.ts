import { createFileRoute } from "@tanstack/react-router";

// The metadata of the authorization server AI hosts sign in through (RFC 8414, with its issuer's
// path `/api/auth` inserted): public, it lists only what hosts may use. Imports are deferred, as for the other server routes.
async function handle({ request }: { request: Request }) {
  const [{ authServerMetadataResponse }, { getApp }] = await Promise.all([import("@dispand/domain"), import("../../../../server/app.ts")]);
  return authServerMetadataResponse((await getApp()).auth, request);
}

export const Route = createFileRoute("/.well-known/oauth-authorization-server/api/auth")({ server: { handlers: { GET: handle } } });
