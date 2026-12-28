import { MAX_RESULT_BODY_BYTES } from "@dispand/runner-protocol";

// No request needs more than 1 MiB but an upload (`files.upload`, `files.hold` and `rows.import`, 10 MiB of file plus multipart
// overhead; `organization.importPart`, a copy's part of 8 MiB; `skills.create` and `skills.update`, 8 MiB of files in base64; a file a runner hands back, `/runner/files/<id>`) and a runner tool's
// result (`/mcp/job/files`, up to 20 files of 10 MiB in base64, kept or refused whole) and a Git push (`/git/job/…/git-receive-pack`, 100 MiB): the API
// and auth take small JSON bodies. A body announced larger than its path's cap
// gets a 413 at once, and one without a length (chunked) a 411, so no body runs past its cap;
// browsers and the runner always send the length. `/runner/pair` reads at most 1 KiB itself.
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
export const MAX_UPLOAD_BODY_BYTES = 11 * 1024 * 1024;
// A Git fetch's negotiation through the gateway (`git/gateway.ts`'s `requestBytes`): the runner sends its length.
const MAX_GIT_BODY_BYTES = 16 * 1024 * 1024;
// A push to it (`git/stage.ts`'s `packBytes`, 100 MiB, with its commands), staged there: likewise with its length.
export const MAX_GIT_PUSH_BODY_BYTES = 101 * 1024 * 1024;
// `/mcp`'s largest legal call (the domain's `connector/mcp.ts`, where the SDK caps it again): kept here, as this entry loads no domain code.
const MAX_CONNECTOR_BODY_BYTES = 1.25 * 1024 * 1024;
/** Every procedure that takes a file is here (`body-limits.test.ts`). */
export const UPLOAD_PATHS = new Set([
  "/api/rpc/files/upload",
  "/api/rpc/files/hold",
  "/api/rpc/organization/importPart",
  "/api/rpc/rows/import",
  "/api/rpc/rows/importNew",
  "/api/rpc/skills/create",
  "/api/rpc/skills/update",
]);
export const capOf = (request: Request) => {
  const path = URL.parse(request.url)?.pathname ?? "";
  if (path === "/mcp" || path === "/mcp/") return MAX_CONNECTOR_BODY_BYTES;
  if (path === "/mcp/job/files") return MAX_RESULT_BODY_BYTES;
  if (path.startsWith("/git/job/")) return path.endsWith("/git-receive-pack") ? MAX_GIT_PUSH_BODY_BYTES : MAX_GIT_BODY_BYTES;
  return UPLOAD_PATHS.has(path) || path.startsWith("/runner/files/") ? MAX_UPLOAD_BODY_BYTES : MAX_REQUEST_BODY_BYTES;
};
export const refuseLargeBodies = (request: Request, next: () => Response | Promise<Response>) => {
  if (request.headers.has("transfer-encoding") && !request.headers.has("content-length")) return new Response(null, { status: 411 });
  return Number(request.headers.get("content-length") ?? 0) > capOf(request) ? new Response(null, { status: 413 }) : next();
};
