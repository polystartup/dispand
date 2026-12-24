import { createFileRoute } from "@tanstack/react-router";

async function handle({ request }: { request: Request }) {
  const [{ handleExport }, { getApp }] = await Promise.all([import("../server/exports.ts"), import("../server/app.ts")]);
  return handleExport(request, await getApp());
}

export const Route = createFileRoute("/exports")({
  server: { handlers: { POST: handle } },
});
