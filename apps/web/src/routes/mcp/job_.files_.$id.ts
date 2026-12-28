import { createFileRoute } from "@tanstack/react-router";

// A Job file the runner's MCP proxy hands to a plugin tool (`GET JOB_FILES_PATH/<id>`), by the Job's bearer token.
async function handle({ request, params }: { request: Request; params: { id: string } }) {
  const [{ handleJobFileGive }, { getApp }] = await Promise.all([import("@dispand/domain"), import("../../server/app.ts")]);
  return handleJobFileGive(request, await getApp(), params.id);
}

export const Route = createFileRoute("/mcp/job_/files_/$id")({ server: { handlers: { GET: handle } } });
