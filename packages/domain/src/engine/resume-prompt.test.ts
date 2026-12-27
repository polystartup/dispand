import { dataBlock, dataRule, MAX_RESULT_FILES, TEXT } from "@dispand/runner-protocol";
import { expect, test } from "vitest";
import { answerText, ASK_AGAIN, earlierConversation, MAY_HAVE_RUN, resumePrompt, UNASKED } from "./answers.ts";

test("a restarted chat with no instructions carries only what it missed, and nothing when it missed nothing", () => {
  const unsent = [{ id: "msg_1", text: "Hi" }] as Parameters<typeof resumePrompt>[2];
  expect(resumePrompt("", [], unsent, []).prompt).toBe("The owner wrote: Hi");
  expect(resumePrompt("", [], [], []).prompt).toBe("");
});

test("a resumed native slash invocation stays at the start and later messages remain separate", () => {
  const unsent = [
    { id: "m1", text: "/office:tidy these rows" },
    { id: "m2", text: "Then summarize" },
  ] as Parameters<typeof resumePrompt>[2];
  expect(resumePrompt(null, [], unsent, [])).toMatchObject({ prompt: "/office:tidy these rows", messages: [unsent[0]], laterMessages: [unsent[1]] });
});

test("a resume tells its session to ask again what its lost session asked the owner, and to wait for a consulted agent's answer", () => {
  const waiting = [
    { id: "q1", payload: { kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false } },
    { id: "q2", payload: { kind: "choice", questions: [{ question: "Which file?", header: "File", options: [], multiSelect: false }] } },
    { id: "q3", payload: { kind: "consult", agentId: "a", question: "Go ahead?" } },
  ] as Parameters<typeof resumePrompt>[3];
  const { prompt } = resumePrompt("", [], [], waiting);
  // The requests' words (a Question's are the agent's) sit in a data block, Dispand's outside it.
  const tag = /<(data-[0-9a-f]{32})>/.exec(prompt)![1]!;
  expect(prompt).toBe(
    "Still waiting for the answer of the agent you consulted. It will come as a message.\n\n" +
      `${UNASKED}\n${dataBlock(tag, "permission to use Bash\n“Which file?”")}\n${ASK_AGAIN}\n\n${dataRule(tag)}`,
  );
  expect(prompt).not.toContain("Their answer will come");
});

test("a cloud session's resume never folds a message with files into its prompt: it and those after it follow as messages", () => {
  const unsent = [
    { id: "m1", text: "Hi" },
    { id: "m2", text: "/office:read this", files: [{ id: "att_1", name: "a.pdf" }] },
    { id: "m3", text: "Thanks" },
  ] as Parameters<typeof resumePrompt>[2];
  expect(resumePrompt("", [], unsent, [])).toMatchObject({ prompt: "The owner wrote: Hi", messages: [unsent[0]], laterMessages: [unsent[1], unsent[2]] });
  expect(resumePrompt(null, [], unsent.slice(1), [])).toMatchObject({ messages: [], laterMessages: unsent.slice(1) });
});

test("a runner's resume carries a message with files in its start: its words name their paths, its files go in the start", () => {
  const unsent = [
    { id: "m1", text: "Look", files: [{ id: "att_1", name: "a.png" }] },
    { id: "m2", text: "Thanks" },
  ] as Parameters<typeof resumePrompt>[2];
  const built = resumePrompt("", [], unsent, [], true);
  expect(built.prompt).toBe(
    "The owner wrote: Look\n\nFiles attached to this message, copied into your working folder (paths relative to it):\n" +
      "- .dispand/attachments/att_1/file.png (attached as “a.png”)\n\nThe owner wrote: Thanks",
  );
  expect(built).toMatchObject({ files: [{ attachmentId: "att_1", path: ".dispand/attachments/att_1/file.png" }], messages: unsent, laterMessages: [] });
  // Past the files one start holds, that message and every one after it follow, in order.
  const many = (id: string, n: number) => ({ id, text: id, files: Array.from({ length: n }, (_, i) => ({ id: `${id}_${i}`, name: "f.txt" })) });
  const crowded = [many("m1", 10), many("m2", 15), { id: "m3", text: "Short" }] as Parameters<typeof resumePrompt>[2];
  const held = resumePrompt("", [], crowded, [], true);
  expect(held.files).toHaveLength(10);
  expect(held).toMatchObject({ messages: [crowded[0]], laterMessages: [crowded[1], crowded[2]] });
  // A native command first stays the bare command, its file lines after it, as a send writes it.
  const command = [{ id: "m1", text: "/office:read this", files: [{ id: "att_1", name: "a.pdf" }] }] as Parameters<typeof resumePrompt>[2];
  expect(resumePrompt(null, [], command, [], true)).toMatchObject({
    prompt:
      "/office:read this\n\nFiles attached to this message, copied into your working folder (paths relative to it):\n- .dispand/attachments/att_1/file.pdf (attached as “a.pdf”)",
    files: [{ attachmentId: "att_1", path: ".dispand/attachments/att_1/file.pdf" }],
    messages: command,
  });
  // One that doesn't fit a start (more files than it holds, or its words and file lines past the prompt's room) follows it, as itself.
  for (const big of [
    { id: "m1", text: "/office:read", files: Array.from({ length: MAX_RESULT_FILES + 1 }, (_, i) => ({ id: `att_${i}`, name: "f.txt" })) },
    { id: "m1", text: `/office:read ${"x".repeat(TEXT - 20)}`, files: [{ id: "att_1", name: "a.pdf" }] },
  ]) {
    const follows = resumePrompt(null, [], [big] as Parameters<typeof resumePrompt>[2], [], true);
    expect(follows).toMatchObject({ files: [], messages: [], laterMessages: [big] });
    expect(follows.prompt.length).toBeLessThanOrEqual(TEXT);
  }
});

test("a fresh chat session's context keeps the newest turns that fit and skips tool rows", () => {
  const rows = [
    { role: "user", text: "old ".repeat(50) },
    { role: "assistant", text: "Old answer" },
    { role: "tool", text: "ran a tool" },
    { role: "user", text: "Continue" },
  ] as const;
  const all = earlierConversation([...rows], 10_000);
  const tag = all.match(/<(data-[a-f0-9]{32})>/)?.[1];
  expect(tag).toBeDefined();
  expect(all).toContain(`${dataBlock(tag!, "You answered: Old answer")}\n\nThe owner wrote: Continue\n\n${dataRule(tag!)}`);
  expect(earlierConversation([...rows], 10_000)).not.toContain(tag!);
  const singleReply = earlierConversation([rows[1]], TEXT);
  expect(earlierConversation([rows[1]], singleReply.length)).toHaveLength(singleReply.length);
  expect(earlierConversation([rows[1]], singleReply.length - 1)).toBe("");
  expect(all).not.toContain("ran a tool");
  const tight = earlierConversation([...rows], 200);
  expect(tight.length).toBeLessThanOrEqual(200);
  expect(tight).toContain("Continue");
  expect(tight).not.toContain("old old");
  expect(earlierConversation([], 10_000)).toBe("");
  expect(earlierConversation([...rows], 10)).toBe("");
  // Messages whose content retention removed tell nothing: with only those, there is nothing earlier.
  const withRemoved = earlierConversation([{ role: "user", text: "" }, { role: "assistant", text: "" }, ...rows], 10_000);
  expect(withRemoved.replaceAll(/data-[a-f0-9]{32}/g, "TAG")).toBe(all.replaceAll(tag!, "TAG"));
  expect(
    earlierConversation(
      [
        { role: "user", text: "" },
        { role: "assistant", text: "" },
      ],
      10_000,
    ),
  ).toBe("");
});

test("an answer its lost session may have acted on goes with its warning, in one text: both fit, or both follow", () => {
  const q = { id: "q_1", payload: { kind: "permission", toolName: "Bash" }, answer: { kind: "permission", decision: "allow" } };
  const answered = [{ ...q, warned: true }] as Parameters<typeof resumePrompt>[1];
  const words = `${answerText(answered[0]!)}\n\n${MAY_HAVE_RUN}`;
  expect(resumePrompt("", answered, [], []).prompt).toBe(words);
  // Room for the answer alone, not its warning: the answer follows, never sent without it.
  const original = "x".repeat(TEXT - 2 - words.length + 1);
  expect(resumePrompt(original, answered, [], [])).toMatchObject({ answers: [], laterAnswers: answered });
  // Without a warning, the same room holds it.
  const plain = [q] as Parameters<typeof resumePrompt>[1];
  expect(resumePrompt(original, plain, [], []).answers).toEqual(plain);
});
