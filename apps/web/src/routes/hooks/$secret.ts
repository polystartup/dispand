import { createFileRoute } from "@tanstack/react-router";

async function handle({ request, params }: { request: Request; params: { secret: string } }) {
  const [{ handleWebhook }, { getApp }] = await Promise.all([import("../../server/webhooks.ts"), import("../../server/app.ts")]);
  const { db, secrets } = await getApp();
  return handleWebhook(request, db, secrets, params.secret);
}

export const Route = createFileRoute("/hooks/$secret")({
  server: { handlers: { POST: handle } },
});
