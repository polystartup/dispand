import { expect, onTestFinished, test, vi } from "vitest";
import type { App } from "./app.ts";
import { loadServerConfig } from "./config.ts";

const startOwnApp = vi.fn<(stop: () => void) => Promise<void>>(async () => {});
const setApp = vi.fn();
vi.mock("./app.ts", () => ({ startOwnApp, setApp, closeApp: async () => {}, closeHub: async () => {} }));

/** `serve` on a free port of the loopback, stopped with its signal handlers when the test ends. */
async function served(app: App | undefined) {
  const { serve } = await import("../server.ts");
  const listeners = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  const rejected = process.listeners("unhandledRejection");
  const server = await serve(app, { ...loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development"), host: "127.0.0.1", port: 0 });
  onTestFinished(async () => {
    await server.close(true);
    for (const l of process.listeners("unhandledRejection")) if (!rejected.includes(l)) process.off("unhandledRejection", l);
    // serve's own signal handlers, not the test runner's.
    for (const signal of ["SIGINT", "SIGTERM"] as const) for (const l of process.listeners(signal)) if (!listeners[signal].includes(l)) process.off(signal, l);
  });
  // The start `serve` sets off is an import away.
  await vi.dynamicImportSettled();
  return server;
}

test("serve without an app starts its own once listening, not at the first request, and exits 1 when that one may not run", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  onTestFinished(() => exit.mockRestore());
  await served(undefined);
  expect(startOwnApp).toHaveBeenCalledOnce();
  expect(exit).not.toHaveBeenCalled();
  startOwnApp.mock.calls[0]![0]();
  expect(exit).toHaveBeenCalledWith(1);
});

test("a server whose own app can't be loaded ends at once, rather than answer nothing", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => (exit.mockRestore(), said.mockRestore()));
  startOwnApp.mockRejectedValueOnce(new Error("not loaded"));
  await served(undefined);
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
});

test("serve with the entry's own app starts nothing of its own", async () => {
  startOwnApp.mockClear();
  const app = {} as App;
  await served(app);
  expect(setApp).toHaveBeenCalledWith(app);
  expect(startOwnApp).not.toHaveBeenCalled();
});

test("a rejection nobody listened for is logged without its words, and the server goes on", async () => {
  const before = process.listeners("unhandledRejection");
  const server = await served({} as App);
  const [listener] = process.listeners("unhandledRejection").filter((l) => !before.includes(l));
  const domain = await import("@dispand/domain");
  const logged = vi.spyOn(domain, "logError").mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  // What Node calls instead of ending the process, once anything listens.
  const lost = new Error("lost");
  listener!(lost, Promise.resolve());
  await vi.waitFor(() => expect(logged).toHaveBeenCalledWith("unhandled rejection", lost));
  // One that can't be logged so is still heard once, and never by the listener again.
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => said.mockRestore());
  logged.mockImplementationOnce(() => {
    throw new Error("no log");
  });
  listener!(lost, Promise.resolve());
  await vi.waitFor(() => expect(said).toHaveBeenCalledTimes(1));
  expect((await fetch(server.url!, { method: "POST", body: new Blob(["{}"]).stream(), duplex: "half" } as RequestInit)).status).toBe(411);
});

test("serve keeps an idle connection longer than a reverse proxy does, so none is closed under a request it sends", async () => {
  const server = await served({} as App);
  // Any answer says it: this one is a 411, given before the app is reached.
  const answer = await fetch(server.url!, { method: "POST", body: new Blob(["{}"]).stream(), duplex: "half" } as RequestInit);
  // Caddy's 2 minutes are the longest of the usual proxies.
  expect(Number(/timeout=(\d+)/.exec(answer.headers.get("keep-alive")!)![1])).toBeGreaterThan(120);
});

test("a body is capped by its path: a file a runner hands back and an upload get 11 MiB, a runner tool's result more, the rest 1 MiB", async () => {
  const server = await served({} as App);
  // the test's own server on the loopback (a Semgrep SSRF false positive)
  const status = async (path: string, mib: number) =>
    // nosemgrep
    (await fetch(new URL(path, server.url), { method: "POST", body: Buffer.alloc(mib * 1024 * 1024) })).status;
  expect(await status("/api/rpc/tables/list", 2)).toBe(413);
  expect(await status("/runner/files/req_1", 2)).not.toBe(413);
  expect(await status("/runner/files/req_1", 12)).toBe(413);
  expect(await status("/api/rpc/files/upload", 2)).not.toBe(413);
  expect(await status("/mcp/job/files", 12)).not.toBe(413);
});
