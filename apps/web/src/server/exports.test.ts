import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { router } from "@dispand/domain";
import { ownerContext } from "@dispand/domain/test-support";
import { call } from "@orpc/server";
import { serve } from "srvx";
import { expect, onTestFinished, test } from "vitest";
import { handleExport } from "./exports.ts";

/** The app's own server on a free port, its owner confirmed, with a table's rows to send. */
async function served(files?: (read: number) => boolean) {
  const exportsDir = await mkdtemp(join(tmpdir(), "export-route-"));
  onTestFinished(() => rm(exportsDir, { recursive: true, force: true }));
  const owner = await ownerContext();
  const headers = new Headers({ cookie: owner.headers.get("cookie")!, "dispand-organization": owner.organizationId, "dispand-workspace": owner.workspaceId });
  const context = { ...owner, headers, exportsDir };
  const table = await call(router.tables.create, { name: "Deals" }, { context });
  await call(router.files.upload, { tableId: table.id, file: new File(["contents"], "notes.txt") }, { context });
  let reads = 0;
  const { stream } = context.files;
  const store = { ...context.files, stream: (o: string, id: string) => (files && !files(++reads) ? Promise.resolve(null) : stream(o, id)) };
  const server = serve({ port: 0, hostname: "127.0.0.1", silent: true, fetch: (request) => handleExport(request, { ...context, files: store }) });
  await server.ready();
  onTestFinished(() => server.close(true));
  const ask = (body: unknown, more: Record<string, string> = {}) =>
    fetch(server.url!, {
      method: "POST",
      headers: { ...Object.fromEntries(headers), "content-type": "application/json", ...more },
      body: JSON.stringify(body),
    });
  const confirm = () => call(router.organization.confirm, { password: "correct horse battery" }, { context });
  return { ask, confirm, exportsDir, input: { workspaceId: owner.workspaceId, purpose: "backup", passphrase: "a long passphrase" } };
}

test("the owner's file comes as a download no page can run and nothing keeps; asked unconfirmed, too short or by nobody, it is refused as the API does", async () => {
  const { ask, confirm, input } = await served();
  const unconfirmed = await ask(input);
  expect(unconfirmed.status).toBe(403);
  expect(await unconfirmed.json()).toMatchObject({ code: "FORBIDDEN", data: { key: "export.notConfirmed" } });
  await confirm();
  expect((await ask({ ...input, passphrase: "short" })).status).toBe(400);
  expect((await ask(undefined)).status).toBe(400);
  expect((await ask({ ...input, passphrase: "x".repeat(20_000) })).status).toBe(413);
  expect((await ask(input, { cookie: "" })).status).toBe(401);
  // Another site's page can send no header of its own.
  expect((await ask(input, { "dispand-organization": "" })).status).toBe(404);

  const file = await ask(input);
  expect(file.status).toBe(200);
  expect(file.headers.get("content-disposition")).toMatch(/^attachment; filename\*=UTF-8''main-workspace-\d{4}-\d\d-\d\d\.dispand$/);
  expect(file.headers.get("cache-control")).toBe("no-store, no-transform");
  expect(file.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  expect(
    Buffer.from(await file.arrayBuffer())
      .subarray(0, 21)
      .toString(),
  ).toBe("age-encryption.org/v1");
});

// Its file is there as the workspace is counted, then checked, and gone from the store as its turn comes.
test("an export that fails midway cuts the download: the browser never takes it for whole", async () => {
  const { ask, confirm, input, exportsDir } = await served((read) => read < 3);
  await confirm();
  const file = await ask(input);
  expect(file.status).toBe(200);
  await expect(file.blob()).rejects.toThrow();
  await expect.poll(() => readdir(exportsDir)).toEqual([]);
});
