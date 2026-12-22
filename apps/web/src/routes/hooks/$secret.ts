import { createFileRoute } from "@tanstack/react-router";

async function handle({ request, params }: { request: Request; params: { secret: string } }) {
  const [{ handleWebhook }, { getApp }] = await Promise.all([import("../../server/webhooks.ts"), import("../../server/app.ts")]);
  return handleWebhook(request, (await getApp()).db, params.secret);
}

export const Route = createFileRoute("/hooks/$secret")({
  server: { handlers: { POST: handle } },
});
