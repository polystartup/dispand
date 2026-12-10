import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { EFFORTS, type HarnessModel, HarnessModels } from "@dispand/runner-protocol";
import { tmpdir } from "node:os";
import type { ModelListResponse } from "./codex/protocol/v2/ModelListResponse.ts";
import { CodexRpc } from "./codex/rpc.ts";
import { type Launch, spawnIn } from "./sandbox/worker.ts";

function model(id: string, label: string, levels?: string[]): HarnessModel {
  return levels ? { id, label, efforts: EFFORTS.filter((level) => levels.includes(level)) } : { id, label };
}

/** Discover through the installed CLI without sending a prompt or starting a model turn. */
export async function discoverModels(harness: "codex" | "claude-code", path: string | undefined, env: NodeJS.ProcessEnv, launch?: Launch, cwd = tmpdir()) {
  if (!path) throw new Error("CLI unavailable");
  if (harness === "codex") {
    const rpc = await CodexRpc.spawn(path, env, cwd, AbortSignal.timeout(20_000), launch);
    try {
      const models: HarnessModel[] = [];
      let cursor: string | null = null;
      do {
        const page: ModelListResponse = await rpc.request("model/list", { cursor, limit: 100 });
        models.push(
          ...page.data
            .filter((m) => !m.hidden)
            .map((m) =>
              model(
                m.model,
                m.displayName,
                m.supportedReasoningEfforts?.map((e) => e.reasoningEffort),
              ),
            ),
        );
        cursor = page.nextCursor;
      } while (cursor && models.length < 500);
      return HarnessModels.parse(models);
    } finally {
      await rpc.close();
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  async function* input(): AsyncGenerator<SDKUserMessage> {
    await new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
    yield* [];
  }
  const session = query({
    prompt: input(),
    options: { pathToClaudeCodeExecutable: path, env, cwd, abortController: controller, persistSession: false, ...spawnIn(launch, cwd) },
  });
  try {
    return HarnessModels.parse(
      (await session.supportedModels()).map((m) => model(m.value, m.displayName, m.supportsEffort === false ? [] : m.supportedEffortLevels)),
    );
  } finally {
    controller.abort();
    clearTimeout(timer);
    session.close();
  }
}
