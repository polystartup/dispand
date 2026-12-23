import { createFileRoute } from "@tanstack/react-router";

// A file a runner hands back for a `files.send`, by its runner token (`RUNNER_FILES_PATH`).
async function handle({ request, params }: { request: Request; params: { id: string } }) {
  const [{ handleRunnerFile }, { getApp }] = await Promise.all([import("@dispand/domain"), import("../../server/app.ts")]);
  return handleRunnerFile(request, await getApp(), params.id);
}

export const Route = createFileRoute("/runner/files/$id")({
  server: { handlers: { POST: handle } },
});
