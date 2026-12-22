import { createFileRoute } from "@tanstack/react-router";

// Better Auth's routes, with the authorization server's own paths gated (`connectorAuthHandler`).
async function handle({ request }: { request: Request }) {
  const [{ connectorAuthHandler }, { getApp }] = await Promise.all([import("@dispand/domain"), import("../../server/app.ts")]);
  const app = await getApp();
  return connectorAuthHandler((req) => app.auth.handler(req), app)(request);
}

export const Route = createFileRoute("/api/auth/$")({
  server: { handlers: { GET: handle, POST: handle } },
});
