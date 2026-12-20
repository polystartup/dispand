import { createFileRoute } from "@tanstack/react-router";

async function handle({ request }: { request: Request }) {
  const [{ handlePair }, { getApp }] = await Promise.all([import("../../server/pair.ts"), import("../../server/app.ts")]);
  const app = await getApp();
  return handlePair(request, app.db, app.appUrl);
}

export const Route = createFileRoute("/runner/pair")({
  server: { handlers: { POST: handle } },
});
