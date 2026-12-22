import { createFileRoute } from "@tanstack/react-router";

// `/mcp`'s protected resource metadata (RFC 9728), which its 401 points to: public, it names only
// the resource and its authorization server. Imports are deferred, as for the other server routes.
async function handle() {
  const [{ protectedResourceMetadataResponse }, { getApp }] = await Promise.all([import("@dispand/domain"), import("../../../server/app.ts")]);
  return protectedResourceMetadataResponse(await getApp());
}

export const Route = createFileRoute("/.well-known/oauth-protected-resource/mcp")({ server: { handlers: { GET: handle } } });
