import { createFileRoute } from "@tanstack/react-router";

// The endpoint AI hosts connect to: Dispand's preview tools over MCP, for anyone. Imports are
// deferred, as for the other server routes.
async function handle({ request }: { request: Request }) {
  const [{ handleConnectorMcp }, { getApp }] = await Promise.all([import("@dispand/domain"), import("../../server/app.ts")]);
  return handleConnectorMcp(request, await getApp());
}

export const Route = createFileRoute("/mcp/")({ server: { handlers: { GET: handle, POST: handle, DELETE: handle } } });
