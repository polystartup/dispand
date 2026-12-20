import { createFileRoute } from "@tanstack/react-router";

async function handle({ request }: { request: Request }) {
  const [{ handleCollect }, { getApp }] = await Promise.all([import("../../server/pair.ts"), import("../../server/app.ts")]);
  const app = await getApp();
  return handleCollect(request, app.db, app.commit);
}

export const Route = createFileRoute("/runner/pair-collect")({
  server: { handlers: { POST: handle } },
});
