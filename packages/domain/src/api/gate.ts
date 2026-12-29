import { ORPCError, os } from "@orpc/server";
import type { BetterAuthRateLimitStorage } from "better-auth";
import { tokenRefused } from "../connector/limits.ts";
import type { Db } from "../db/client.ts";
import { inScope } from "../db/scope.ts";
import { logError } from "../log.ts";
import { storableInput, validation } from "../rpc/context.ts";
import { annotate, meter, recordError, tracer } from "../telemetry/index.ts";
import type { TokenGroup } from "../tokens/model.ts";
import { findAccessToken } from "../tokens/tokens.ts";
import type { Access } from "../workspace/authorize.ts";
import { organizationRefusal } from "../workspace/gate.ts";

// The read API's own gate (`/api/v1`): an access token in `Authorization: Bearer`, and nothing else. It reads no
// session, no cookie and no header naming a workspace, and none of the app's gates (`rpc/context.ts`) knows a token:
// a procedure admits a token only by being made with `api` here.

/** What the read API needs of the app. */
export type ApiApp = { db: Db; rateLimits: BetterAuthRateLimitStorage };
type ApiContext = ApiApp & { headers: Headers; resHeaders: Headers };

const spans = tracer("api");
const calls = meter("api").counter("dispand.api.calls", { description: "Calls to the read API, by group and what its gate said" });

/** The bodies' shapes are `http.ts`'s; declared here, each is in the OpenAPI document. */
const base = os
  .$context<ApiContext>()
  .$meta<{ group?: TokenGroup }>({})
  .errors({ BAD_REQUEST: {}, UNAUTHORIZED: {}, FORBIDDEN: {}, NOT_FOUND: {}, TOO_MANY_REQUESTS: {} });

/** Every call in a span named after it: its group, its person once known and how it ended, never its input or its output. */
const traced = base.middleware(({ path, procedure, next }) =>
  spans.startActiveSpan(`api.${path.join(".")}`, { attributes: { "dispand.api.group": procedure["~orpc"].meta.group } }, async (span) => {
    let result = "ok";
    try {
      return await next();
    } catch (err) {
      result = err instanceof ORPCError ? (err.code as string) : "error";
      recordError(span, result);
      if (!(err instanceof ORPCError)) logError("read API call failed", err);
      throw err;
    } finally {
      span.setAttribute("dispand.result", result);
      span.end();
    }
  }),
);

/**
 * Admits the token's person to its workspace, for the procedure's group, as they may read now: `findAccessToken` reads the
 * token and their role at each call, and a group that takes a permission (`GROUP_PERMISSION`) needs them to hold it still.
 * Every call of a token that answers counts toward its limit. Refused, the caller isn't told which check it was.
 */
export const gate = base.middleware(async ({ context, procedure, errors, next }) => {
  const { group } = procedure["~orpc"].meta;
  const counted = (result: "ok" | "unauthorized" | "forbidden" | "limited") => calls.add(1, { "dispand.api.group": group, "dispand.result": result });
  const bearer = /^Bearer (\S+)$/i.exec(context.headers.get("authorization") ?? "")?.[1];
  const token = bearer ? await findAccessToken(context.db, bearer) : null;
  if (!token) {
    counted("unauthorized");
    throw errors.UNAUTHORIZED();
  }
  const { userId, organizationId, workspaceId, role } = token;
  annotate({ "dispand.owner.id": userId });
  const wait = await tokenRefused(context.rateLimits, token.id);
  if (wait !== null) {
    counted("limited");
    context.resHeaders.set("retry-after", String(wait));
    throw errors.TOO_MANY_REQUESTS();
  }
  // Its groups as its person may read them now (`findAccessToken`): one that takes a permission only while they hold it.
  const allowed = !!group && token.groups.includes(group);
  if (!allowed || organizationRefusal(context.db, organizationId, "request")) {
    counted("forbidden");
    throw errors.FORBIDDEN();
  }
  counted("ok");
  const access: Access = { organizationId, workspaceId, userId, role };
  return inScope({ userId, organizationId, workspaceId }, () => next({ context: { actorId: userId, access } }));
});

/** What every procedure of the read API is made from: a call a token with `group` may make. */
export const api = (group: TokenGroup) => base.meta({ group }).use(traced).use(gate).use(validation).use(storableInput);
