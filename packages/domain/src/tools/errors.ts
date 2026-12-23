import { SayError } from "../messages/index.ts";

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
