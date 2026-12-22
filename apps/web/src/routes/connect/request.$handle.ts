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
  let choice: { cancel: true } | { workspaceId: string };
  if (body?.cancel === true) choice = { cancel: true };
  else if (typeof body?.workspaceId === "string") choice = { workspaceId: body.workspaceId };
  else return json({ refused: "broken" }, 400);
  const app = await getApp();
  const result = await pressConnect(app, params.handle, request.headers, choice);
  // Done with, or already used: the pending request goes, so the page then says "all set".
  const drop = { "set-cookie": dropPending(app.appUrl, params.handle) };
  if ("url" in result) return json(result, 200, drop);
  return json(result, result.refused === "origin" ? 403 : 409, result.refused === "used" ? drop : undefined);
}

export const Route = createFileRoute("/connect/request/$handle")({ server: { handlers: { GET: describe, POST: press } } });
