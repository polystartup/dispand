import { expect, test } from "vitest";
import { readAt, readMarketplace } from "./marketplace-procedures.ts";
import { readDigest } from "./scans.ts";
import { fixtureRepo, lawFirm } from "./test-support.ts";

test("a marketplace's entries read outside a workspace, each at its commit; one that can't be read doesn't stop the others", async () => {
  const plugin = fixtureRepo(lawFirm());
  const repo = fixtureRepo({
    ".claude-plugin/marketplace.json": JSON.stringify({
      name: "firms",
      plugins: [
        { name: "broken", source: { source: "github", repo: "not a repo" } },
        { name: "law-firm", source: { source: "url", url: plugin.url } },
      ],
    }),
  });
  try {
    const read = [];
    for await (const entry of readMarketplace(repo.url, true)) read.push(entry);
    expect(read.map((e) => e.entryName)).toEqual(["broken", "law-firm"]);
    expect(read[0]).toMatchObject({ failed: { key: "marketplaceFile.source.repo" } });
    const lawFirmRead = read[1]!;
    if (!("read" in lawFirmRead)) throw new Error("law-firm was not read");
    expect(lawFirmRead.sha).toBe(plugin.sha);
    expect(lawFirmRead.read.contents.layout).toBe("standard");
    expect(readDigest(lawFirmRead.read)).toMatch(/^[0-9a-f]{64}$/);
    // At an earlier commit, outside a workspace too; an entry the listing no longer names reads nothing.
    const next = plugin.commit({ "run.sh": "echo new\n" });
    expect(next).not.toBe(plugin.sha);
    const again = await readAt(repo.url, "law-firm", plugin.sha, true);
    expect(again?.sha).toBe(plugin.sha);
    expect(readDigest(again!)).toBe(readDigest(lawFirmRead.read));
    expect(await readAt(repo.url, "gone", plugin.sha, true)).toBeNull();
    // `file://` stays refused without the development switch, as for a sync.
    await expect(readMarketplace(repo.url).next()).rejects.toThrow();
  } finally {
    plugin.remove();
    repo.remove();
  }
});
