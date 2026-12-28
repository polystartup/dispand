import { type InitialContext, logError, startExport } from "@dispand/domain";
import { call, ORPCError } from "@orpc/server";
import { encodedName } from "./files.ts";

/** The most a request that starts an export takes: a passphrase, what for and which workspace. */
const MAX_BODY = 16 * 1024;

/**
 * `POST /exports`: the organization's owner downloads an encrypted copy of a workspace, as it is made (`startExport`, which
 * checks who asks, and that they confirmed it, as any procedure does). The passphrase is in the body, never in an address.
 * No other site can ask: the request names its organization in a header of its own, which a browser sends across sites
 * only where the server allows it, and this one never does. A refusal is JSON, as the API's; past the first byte, a failure cuts the response.
 */
export async function handleExport(request: Request, app: Omit<InitialContext, "headers" | "resHeaders">): Promise<Response> {
  const resHeaders = new Headers();
  try {
    const text = await request.text();
    if (text.length > MAX_BODY) return new Response(null, { status: 413 });
    const { name, body } = await call(startExport, parsed(text), {
      context: { ...app, headers: request.headers, resHeaders },
      path: ["organization", "startExport"],
    });
    return new Response(body, {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename*=UTF-8''${encodedName(name)}`,
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        // Neither kept nor held back by a proxy on the way.
        "cache-control": "no-store, no-transform",
        "x-accel-buffering": "no",
      },
    });
  } catch (err) {
    const known = err instanceof ORPCError && err.status < 500;
    if (!known) logError("workspace export refused", err);
    const refused = known ? err : new ORPCError("INTERNAL_SERVER_ERROR");
    return Response.json(refused.toJSON(), { status: refused.status, headers: { "cache-control": "no-store" } });
  }
}

/** The body as JSON; nothing the procedure's schema takes when it isn't. */
function parsed(text: string): never {
  try {
    return JSON.parse(text) as never;
  } catch {
    return undefined as never;
  }
}
