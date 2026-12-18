// Claude Code's frames for usage tests, shaped as the Agent SDK yields them, with the counts a
// real session reported (Claude Code 2.1.332, plan login) and invented ids.
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

const SONNET = "claude-sonnet-5-5";
const HAIKU = "claude-haiku-5-5";

/** A main-loop call's input usage (`message_start`), its 1-hour cache writes among its writes. */
type Opening = { input: number; read: number; write1h: number };

/** One main-loop call: its `message_start`, its assistant frames (one per content block, repeating the opening usage), its `message_delta`. */
export function mainCall(id: string, opening: Opening, output: number, blocks = 1, model = SONNET): SDKMessage[] {
  const usage = {
    input_tokens: opening.input,
    cache_read_input_tokens: opening.read,
    cache_creation_input_tokens: opening.write1h,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: opening.write1h },
    output_tokens: 1,
  };
  const frame = (event: unknown) => ({ type: "stream_event", parent_tool_use_id: null, session_id: "cli-1", uuid: `${id}-e`, event }) as SDKMessage;
  return [
    frame({ type: "message_start", message: { id, model, usage } }),
    ...Array.from({ length: blocks }, () => ({ type: "assistant", parent_tool_use_id: null, session_id: "cli-1", message: { id, model, usage, content: [] } }) as unknown as SDKMessage),
    frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { ...usage, output_tokens: output } }),
    frame({ type: "message_stop" }),
  ];
}

/** A subagent's call that ran a tool: one frame, under its Task's tool use, repeating its opening usage (its output never final). */
export function subagentCall(id: string, opening: Opening, model = SONNET): SDKMessage {
  const usage = {
    input_tokens: opening.input,
    cache_read_input_tokens: opening.read,
    cache_creation_input_tokens: opening.write1h,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: opening.write1h },
    output_tokens: 4,
  };
  return { type: "assistant", parent_tool_use_id: "toolu_task", session_id: "cli-1", message: { id, model, usage, content: [] } } as unknown as SDKMessage;
}

type Totals = { input: number; output: number; read: number; write: number; write1h: number };
const totals = (t: Totals) => ({
  inputTokens: t.input,
  outputTokens: t.output,
  cacheReadInputTokens: t.read,
  cacheCreationInputTokens: t.write,
  cacheCreationEphemeral1hInputTokens: t.write1h,
  cacheCreationEphemeral5mInputTokens: t.write - t.write1h,
});

/** A turn's result, with the CLI's cumulative totals per model. */
export function resultWith(modelUsage: Record<string, Totals>, cut = false): SDKMessage {
  const by = Object.fromEntries(Object.entries(modelUsage).map(([model, t]) => [model, totals(t)]));
  return (
    cut
      ? { type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming", errors: [], session_id: "cli-1", modelUsage: by }
      : { type: "result", subtype: "success", is_error: false, result: "done", session_id: "cli-1", modelUsage: by }
  ) as SDKMessage;
}

/**
 * A turn of three main-loop calls, the first running a subagent: the subagent's calls (5-minute
 * cache writes) and the session's title (a Haiku call) send no frame and arrive only in the result.
 */
export const threeCalls: SDKMessage[] = [
  ...mainCall("msg_a", { input: 2, read: 13_386, write1h: 7000 }, 146, 2),
  ...mainCall("msg_b", { input: 2, read: 20_386, write1h: 2204 }, 74),
  ...mainCall("msg_c", { input: 2, read: 22_590, write1h: 81 }, 3),
  resultWith({
    [HAIKU]: { input: 1250, output: 186, read: 0, write: 0, write1h: 0 },
    [SONNET]: { input: 8, output: 227, read: 56_362, write: 22_139, write1h: 9285 },
  }),
];

/** A turn cut mid-call: its `message_delta` still says 1, the error result holds what had streamed (173). */
export const cutTurn: SDKMessage[] = [
  ...mainCall("msg_d", { input: 2, read: 20_331, write1h: 0 }, 1),
  resultWith(
    {
      [HAIKU]: { input: 1195, output: 22, read: 0, write: 0, write1h: 0 },
      [SONNET]: { input: 2, output: 173, read: 20_331, write: 0, write1h: 0 },
    },
    true,
  ),
];

/** The cut session resumed in a new process: its totals start from what its transcript saved. */
export const resumedTurn: SDKMessage[] = [
  ...mainCall("msg_e", { input: 4, read: 20_331, write1h: 362 }, 3),
  resultWith({
    [HAIKU]: { input: 1195, output: 22, read: 0, write: 0, write1h: 0 },
    [SONNET]: { input: 6, output: 176, read: 40_662, write: 362, write1h: 362 },
  }),
];

/**
 * A turn on Haiku 5.5 (long-context rates above 100,000 prompt tokens) whose first main call runs a
 * subagent of 8 calls of 30,000 prompt tokens each: its 7 calls that ran a tool send a frame, its last
 * (its answer, in the Task's result) and the session's title send none (Claude Code 2.1.346).
 */
export const subagentTurn: SDKMessage[] = [
  ...mainCall("msg_f", { input: 2, read: 18_000, write1h: 0 }, 50, 1, HAIKU),
  ...Array.from({ length: 7 }, (_, i) => subagentCall(`msg_s${i}`, { input: 2, read: 29_998, write1h: 0 }, HAIKU)),
  ...mainCall("msg_g", { input: 2, read: 20_000, write1h: 0 }, 3, 1, HAIKU),
  // The subagent's 8 calls (16 input, 239,984 read, 320 out) and the title (1,250 in, 20 out) beyond the main calls.
  resultWith({ [HAIKU]: { input: 1270, output: 393, read: 277_984, write: 0, write1h: 0 } }),
];
