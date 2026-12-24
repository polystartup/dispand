import { type AnyRoute, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { expect, test } from "vitest";
import { linkReturn } from "../lib/link-return.ts";
import { workspaceSearch } from "../lib/workspace.tsx";
import { Route as Index } from "./_app.index.tsx";

/** "/" under the app's root (its `?w`), with `/assistant` beside it, loaded as the server render loads it (no DOM here): where the document goes. */
async function serverLoad(url: string) {
  const root = createRootRoute({ ...workspaceSearch });
  const routeTree = root.addChildren([
    // Typed as the app types it, under the generated tree: only its redirect is under test here.
    createRoute({ getParentRoute: () => root, path: "/", beforeLoad: Index.options.beforeLoad as never }) as unknown as AnyRoute,
    createRoute({ getParentRoute: () => root, path: "/assistant" }),
  ]);
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [url] }) });
  await router.load();
  const { options } = (router as unknown as { _serverResult: { redirect: { options: { href: string; statusCode: number } } } })._serverResult.redirect;
  return { status: options.statusCode, location: options.href };
}

test("the app opens on a new conversation, in the workspace ?w names", async () => {
  expect(await serverLoad("/")).toEqual({ status: 307, location: "/assistant?run=new" });
  const { location } = await serverLoad("/?w=ws_b");
  expect(Object.fromEntries(new URL(location, "http://app").searchParams)).toEqual({ run: "new", w: "ws_b" });
});

test.each(["?linked=oidc", "?link=oidc&error=email_does_not_match"])("a provider link's return keeps what it says (%s) for Your profile", async (search) => {
  const to = new URL((await serverLoad(`/${search}`)).location, "http://app");
  expect(to.searchParams.get("run")).toBe("new");
  expect(linkReturn(to.search, "ada@example.com")).toEqual(linkReturn(search, "ada@example.com"));
});
