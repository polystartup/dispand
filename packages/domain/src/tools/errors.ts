import { SayError, storedText } from "../messages/index.ts";

/**
 * A failed listing or call, with a short reason made here (host, status): never the server's own
 * text as it came, as an error body or message may echo the headers. A refusal may quote one
 * redacted, bounded line of it (`tools.fail.answeredSaying`, made in `tools/mcp.ts`).
 */
export class ToolError extends SayError {
  override name = "ToolError";
  /** The call failed after Dispand gave its server a confirmation (`Confirming`): the Audit keeps that it did. */
  confirmed?: true;
}

/** Whether a listing failed because (the words of `toolError` for 401 and 403) the server refused it without credentials (401 or 403). */
export const refusedListing = (actionsError: string | null) => {
  if (actionsError === null) return false;
  const text = storedText(actionsError);
  return "key" in text
    ? text.key === "tools.fail.needsScope" ||
        (text.key === "tools.fail.refusedHeaders" && [401, 403].includes(Number(text.values?.status))) ||
        text.key === "tools.fail.signInAsked"
    : /refused the request \((?:401|403)\)/.test(actionsError);
};
