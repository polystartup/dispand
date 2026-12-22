import { createFileRoute } from "@tanstack/react-router";

// The consent page's calls for the pending request its handle names: GET, what the page shows
// (`describeConnect`); POST, the Connect or Cancel press (`pressConnect`), same-origin only. No span
// records the path (`telemetry-requests.mjs`): the press makes its own.
const json = (body: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...Object.fromEntries(new Headers(headers)) } });

async function describe({ request, params }: { request: Request; params: { handle: string } }) {
  const [{ describeConnect }, { getApp }] = await Promise.all([import("@dispand/domain"), import("../../server/app.ts")]);
  return json(await describeConnect(await getApp(), params.handle, request.headers));
}

async function press({ request, params }: { request: Request; params: { handle: string } }) {
  const [{ dropPending, pressConnect }, { getApp }] = await Promise.all([import("@dispand/domain"), import("../../server/app.ts")]);
  if (!request.headers.get("content-type")?.startsWith("application/json")) return json({ refused: "broken" }, 415);
  const body = (await request.json().catch(() => null)) as { workspaceId?: unknown; cancel?: unknown } | null;
  const choice = body?.cancel === true ? { cancel: true as const } : typeof body?.workspaceId === "string" ? { workspaceId: body.workspaceId } : undefined;
  if (!choice) return json({ refused: "broken" }, 400);
  const app = await getApp();
  const result = await pressConnect(app, params.handle, request.headers, choice);
  // Done with: the pending request goes, so a reload shows the page's "all set".
  return "url" in result ? json(result, 200, { "set-cookie": dropPending(app.appUrl, params.handle) }) : json(result, result.refused === "origin" ? 403 : 409);
}

export const Route = createFileRoute("/connect/request/$handle")({ server: { handlers: { GET: describe, POST: press } } });
