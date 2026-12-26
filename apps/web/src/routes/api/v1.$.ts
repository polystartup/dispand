import { createFileRoute } from "@tanstack/react-router";

// The read API for access tokens, and its OpenAPI document. Every method: one it has no call for is its own 404, not a page.
async function handle({ request }: { request: Request }) {
  const [{ handleApi }, { getApp }] = await Promise.all([import("@dispand/domain"), import("../../server/app.ts")]);
  return handleApi(request, await getApp());
}

export const Route = createFileRoute("/api/v1/$")({ server: { handlers: { ANY: handle } } });
