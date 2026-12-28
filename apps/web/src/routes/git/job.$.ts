import { createFileRoute } from "@tanstack/react-router";

// The Git gateway: a Job's session fetches the repositories it opened, through its runner, with the Job's bearer token, never a
// session's. Every method: the gateway answers what it doesn't serve itself.
async function handle({ request }: { request: Request }) {
  const [{ handleGitGateway }, { getApp }] = await Promise.all([import("@dispand/domain"), import("../../server/app.ts")]);
  return handleGitGateway(request, await getApp());
}

export const Route = createFileRoute("/git/job/$")({ server: { handlers: { ANY: handle } } });
