import { isNotFound, isRedirect } from "@tanstack/react-router";
import { ORPCError } from "@orpc/server";

/**
 * Every `createServerFn` handler goes through this (`safe.test.ts` enforces it). Expected
 * outcomes pass through: redirects, not-found, and API errors with a client-facing status.
 * Anything else is logged here without its message (a failed query's holds its parameters: tokens,
 * e-mails), and replaced by a generic error, so internals (SQL, paths, hosts) never reach the HTML or the client.
 */
export function safe<Args extends unknown[], Result>(handler: (...args: Args) => Promise<Result>): (...args: Args) => Promise<Result> {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      if (isRedirect(error) || isNotFound(error)) throw error;
      if (error instanceof ORPCError && error.status < 500) throw error;
      // Imported here, as the routes do: this file is also in the client's bundle.
      (await import("@dispand/domain")).logError("server function failed", error);
      // No `cause`: it could be serialized to the client along with the error.
      // eslint-disable-next-line preserve-caught-error
      throw new Error("Something went wrong");
    }
  };
}
