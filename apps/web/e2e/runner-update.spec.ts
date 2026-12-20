import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { FakeRunner } from "./fake-runner.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";

// Signs in itself, and its runner requests carry no owner cookies: the project's shared session is not used.
test.use({ storageState: { cookies: [], origins: [] } });

test("an incompatible runner can update from Settings using its separate authenticated channel", async ({ page, request }) => {
  // The server offers an update only when it knows this build's runner (`pnpm run build` writes it, as CI does first).
  expect(existsSync(new URL("../public/runner/build.json", import.meta.url)), "The runner isn't built: run `pnpm run build` before the end-to-end tests.").toBe(
    true,
  );
  await page.goto("/");
  await hydrated(page);
  if (page.url().endsWith("/setup")) {
    await page.getByLabel("Name").fill("Ada");
    await page.getByLabel("Setup code").fill("dev-setup-code-0123456789");
    await page.getByLabel("Email").fill("ada@example.com");
    await page.getByLabel("Password").fill("correct horse battery");
    await page.getByRole("button", { name: "Create account" }).click();
  } else {
    await page.getByLabel("Email").fill("ada@example.com");
    await page.getByLabel("Password").fill("correct horse battery");
    await page.getByRole("button", { name: "Sign in" }).click();
  }
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  // Add Runner offers the container runner only: a bare install pairs as `dispand-runner pair` does, as install.sh would.
  const { code, secret } = await FakeRunner.request(page);
  await rpc(page, "runners/approvePairing", { code, name: "Update test machine" });
  const paired = await request.post("/runner/pair-collect", { data: { secret } });
  const { token } = await paired.json();
  const headers = { authorization: `Bearer ${token}`, "dispand-runner-build": "0".repeat(64) };
  expect((await request.post("/runner/update", { headers: { ...headers, authorization: "Bearer invalid" } })).status()).toBe(401);
  expect((await request.post("/runner/update", { headers: { ...headers, "dispand-runner-build": "bad" } })).status()).toBe(400);
  expect(await (await request.post("/runner/update", { headers })).json()).toEqual({ update: false });
  // No session WebSocket was opened: only the update channel is reachable.
  await page.goto("/settings/harnesses/runners");
  await expect(page.getByRole("button", { name: /Update test machine/ })).toContainText("Update available");
  await page.getByRole("button", { name: /Update test machine/ }).click();
  await page.getByRole("button", { name: "Update runner", exact: true }).click();
  await expect(page.getByRole("button", { name: "Updating…", exact: true })).toBeDisabled();
  await page.screenshot({ path: "/tmp/dispand-runner-update.png" });
  expect(await (await request.post("/runner/update", { headers })).json()).toEqual({ update: true });
  expect(await (await request.post("/runner/update", { headers })).json()).toEqual({ update: false });
  const { buildId } = await (await request.get("/runner/build.json")).json();
  await request.post("/runner/update", { headers: { ...headers, "dispand-runner-build": buildId } });
  await expect(page.getByText("Runner is up to date.")).toBeVisible({ timeout: 15_000 });
});
