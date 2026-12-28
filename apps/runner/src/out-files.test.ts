import { mkdir, mkdtemp, readdir, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MAX_FILE_BYTES } from "@dispand/runner-protocol";
import { expect, test, vi } from "vitest";
import { withoutFiles } from "./mcp-proxy.ts";
import { linkedFiles, removeLinked } from "./out-files.ts";

const link = (path: string, name?: string) => ({ type: "resource_link", uri: pathToFileURL(path).href, ...(name ? { name } : {}) });

async function outbox() {
  const dir = await mkdtemp(join(tmpdir(), "outbox-"));
  const outside = join(await mkdtemp(join(tmpdir(), "host-")), "secret.txt");
  await writeFile(outside, "the runner's own");
  return { dir, outside };
}

test("only a regular file directly in the outbox is read, claimed first: not a link, not one in a folder, not one elsewhere", async () => {
  const { dir, outside } = await outbox();
  await writeFile(join(dir, "report.pdf"), "%PDF-1.7");
  await symlink(outside, join(dir, "link.txt"));
  await mkdir(join(dir, "sub"));
  await writeFile(join(dir, "sub", "deep.txt"), "deep");
  await symlink(dir, join(dir, "loop"));
  const parts = [
    link(join(dir, "report.pdf"), "Report.pdf"),
    link(join(dir, "link.txt")),
    link(join(dir, "sub", "deep.txt")),
    link(join(dir, "loop", "report.pdf")),
    link(join(dir, "sub")),
    link(outside),
    { type: "resource_link", uri: "https://example.com/report.pdf" },
    { type: "text", text: pathToFileURL(join(dir, "report.pdf")).href },
  ];
  const got = await linkedFiles(parts, dir, 0);
  expect("refused" in got).toBe(false);
  const [report, ...others] = got.files;
  expect(report).toMatchObject({ name: "Report.pdf", base64: Buffer.from("%PDF-1.7").toString("base64") });
  expect(others).toEqual([null, null, null, null, null, null, null]);
  // Claimed under the proxy's own name: a later file of the same name is never the one removed.
  expect(report!.path.startsWith(join(dir, ".taken-"))).toBe(true);
  await writeFile(join(dir, "report.pdf"), "the next call's");
  await removeLinked([report!]);
  expect((await readdir(dir)).sort()).toEqual(["link.txt", "loop", "report.pdf", "sub"]);
  // The link's target is untouched, and still the runner's.
  expect((await readdir(join(outside, ".."))).length).toBe(1);
});

test("more links than a result keeps are refused before any is read", async () => {
  const { dir } = await outbox();
  const names = Array.from({ length: 20 }, (_, i) => `f${i}.txt`);
  for (const n of names) await writeFile(join(dir, n), n);
  const got = await linkedFiles(
    names.map((n) => link(join(dir, n))),
    dir,
    1,
  );
  expect(got).toMatchObject({ refused: "None of the 21 files in this result were kept: a result keeps at most 20." });
  expect((await readdir(dir)).sort()).toEqual(names.sort());
  // In the result, the refused links go with their files: only the reason and the other parts stay.
  const keep = vi.fn(async () => "kept");
  await writeFile(join(dir, "f20.txt"), "f20");
  const all = [...names, "f20.txt"];
  const result = await withoutFiles({ content: [{ type: "text", text: "done" }, ...all.map((n) => link(join(dir, n)))] }, keep, dir);
  expect(keep).not.toHaveBeenCalled();
  expect(result.content).toEqual([
    { type: "text", text: "done" },
    { type: "text", text: expect.stringContaining("None of the 21 files") },
  ]);
});

test("a linked file is kept for the Job like an embedded one, then removed; a file past the limit is refused whole and removed too", async () => {
  const { dir } = await outbox();
  await writeFile(join(dir, "report.pdf"), "%PDF-1.7");
  const keep = vi.fn(async () => "Files in this result, kept for this Job: att_1");
  const result = await withoutFiles({ content: [{ type: "text", text: "Done." }, link(join(dir, "report.pdf"))] }, keep, dir);
  expect(keep).toHaveBeenCalledWith([{ name: "report.pdf", base64: Buffer.from("%PDF-1.7").toString("base64") }]);
  expect(result).toEqual({
    content: [
      { type: "text", text: "Done." },
      { type: "text", text: "Files in this result, kept for this Job: att_1" },
    ],
  });
  expect(await readdir(dir)).toEqual([]);

  await writeFile(join(dir, "huge.bin"), Buffer.alloc(MAX_FILE_BYTES + 5));
  const refused = await withoutFiles({ content: [link(join(dir, "huge.bin"))] }, keep, dir);
  expect((refused.content as { text: string }[])[0]!.text).toContain("larger than 10 MiB");
  expect(keep).toHaveBeenCalledTimes(1);
  expect(await readdir(dir)).toEqual([]);
});

test("without an outbox (the machine's own server, or no Job), a link goes through as the server gave it", async () => {
  const { dir } = await outbox();
  await writeFile(join(dir, "report.pdf"), "%PDF-1.7");
  const keep = vi.fn(async () => "kept");
  const result = { content: [link(join(dir, "report.pdf"))] };
  expect(await withoutFiles(result, keep)).toBe(result);
  expect(keep).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual(["report.pdf"]);
});

test("a link to no file, or a file URL of another host, is left out; files that pass 64 MiB together are refused whole and removed", async () => {
  const { dir } = await outbox();
  const gone = await linkedFiles([link(join(dir, "gone.txt")), { type: "resource_link", uri: `file://elsewhere${join(dir, "x.txt")}` }], dir, 0);
  expect(gone).toEqual({ files: [null, null] });
  // Seven at the per-file limit: 70 MiB. Sparse, so the disk holds none of it.
  const names = Array.from({ length: 7 }, (_, i) => `big${i}.bin`);
  for (const n of names) {
    await writeFile(join(dir, n), "");
    await truncate(join(dir, n), MAX_FILE_BYTES);
  }
  const got = await linkedFiles(
    names.map((n) => link(join(dir, n))),
    dir,
    0,
  );
  expect(got).toMatchObject({ refused: expect.stringContaining("together they pass 64 MiB"), files: names.map(() => null) });
  expect(await readdir(dir)).toEqual([]);
});
