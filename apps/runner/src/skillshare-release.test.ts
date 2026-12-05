import { afterEach, expect, test, vi } from "vitest";
import { downloadRelease } from "../skillshare-release.ts";

const URL_ = "https://example.com/release.tar.gz";
const archive = Buffer.from("release archive");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("a stalled release download is retried, and fails after its third stalled attempt", async () => {
  let stalls = 1;
  // A stalled transfer never settles until its signal aborts it; a good one answers at once.
  const fetch = vi.fn((_url: string, init: RequestInit) =>
    stalls-- > 0
      ? new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))
      : Promise.resolve(new Response(archive)),
  );
  vi.stubGlobal("fetch", fetch);
  expect(await downloadRelease(URL_, 1, [0, 0])).toEqual(archive);
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockClear();
  stalls = Infinity;
  await expect(downloadRelease(URL_, 1, [0, 0])).rejects.toMatchObject({ name: "TimeoutError" });
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("a refused download waits before it tries again, as long as the host says when it says, and succeeds", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const answers = [
    new Response("rate limited", { status: 403, headers: { "retry-after": "3" } }),
    new Response("try later", { status: 429 }),
    new Response(archive),
  ];
  const fetch = vi.fn(() => Promise.resolve(answers.shift()!));
  vi.stubGlobal("fetch", fetch);
  const download = downloadRelease(URL_, 60_000, [2_000, 10_000]);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  // The host asked for 3 s: no second attempt before then.
  await vi.advanceTimersByTimeAsync(2_999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  // No header: the second wait, 10 s.
  await vi.advanceTimersByTimeAsync(9_999);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(await download).toEqual(archive);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("a GitHub rate limit waits until its reset, and a server error is retried too", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 1_000_000_000_000 });
  const reset = String(1_000_000_000 + 5);
  const answers = [
    new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } }),
    new Response("", { status: 503 }),
    new Response(archive),
  ];
  const fetch = vi.fn(() => Promise.resolve(answers.shift()!));
  vi.stubGlobal("fetch", fetch);
  const download = downloadRelease(URL_, 60_000, [2_000, 10_000]);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await download).toEqual(archive);
});

test("a 403 with quota left waits the backoff, not until the quota's reset, and a 408 is retried", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 1_000_000_000_000 });
  const answers = [
    new Response("", { status: 403, headers: { "x-ratelimit-remaining": "40", "x-ratelimit-reset": String(1_000_000_000 + 3_000) } }),
    new Response("", { status: 408 }),
    new Response(archive),
  ];
  const fetch = vi.fn(() => Promise.resolve(answers.shift()!));
  vi.stubGlobal("fetch", fetch);
  const download = downloadRelease(URL_, 60_000, [2_000, 10_000]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await download).toEqual(archive);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("a permanent refusal fails at once, with no retry", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const fetch = vi.fn(() => Promise.resolve(new Response("not found", { status: 404 })));
  vi.stubGlobal("fetch", fetch);
  await expect(downloadRelease(URL_)).rejects.toThrow("Skillshare release download failed (404)");
  expect(fetch).toHaveBeenCalledTimes(1);
});
