import { createFileRoute } from "@tanstack/react-router";

// Where an AI host sends a person to connect it (the metadata's `authorization_endpoint`): the
// request, its shape checked, is kept in a cookie of its own and the browser goes on to its
// consent page (`beginConnect`). A request whose shape is wrong goes back nowhere, as nothing about
// it is verified: this page says so. No span records it (`telemetry-requests.mjs`).
const REFUSED = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Dispand</title></head><body><main><p>This connection request can't be used. Go back to your AI app and press Connect again.</p></main></body></html>`;

async function handle({ request }: { request: Request }) {
  const [{ beginConnect }, { getApp }] = await Promise.all([import("@dispand/domain"), import("../../server/app.ts")]);
  const begun = beginConnect(await getApp(), new URL(request.url), request.headers.get("cookie"));
  if (!begun) return new Response(REFUSED, { status: 400, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  const headers = new Headers({ location: `/connect/${begun.handle}`, "cache-control": "no-store" });
  for (const cookie of begun.setCookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

export const Route = createFileRoute("/connect/authorize")({ server: { handlers: { GET: handle } } });
