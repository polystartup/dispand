import { expect, test } from "vitest";
import { setup } from "../archive/test-fixture.ts";
import { offeredBy } from "./plugins.ts";

test("a plugin whose repository no longer gives it keeps the templates its agents follow, each pending until an update reads it, those an update left pending as left", async () => {
  const plugin = { ...setup().plugins[0]!, url: "file:///nonexistent/dispand-plugin.git" } as Parameters<typeof offeredBy>[0] & { source: "git" };
  const { offered, unread } = await offeredBy(plugin, [], "marketplace", true);
  expect(unread).toBe(true);
  expect(offered.definitions.agents).toEqual(plugin.templates);
  // Without the rest of the plugin, the tables a template names aren't known: no agent is made from one until then (`definitions.pending`).
  expect(offered.definitions.pending).toEqual({
    ...Object.fromEntries(plugin.templates.map((d) => [d.name.toLowerCase(), d])),
    greeter: plugin.pending[0],
  });
});
