import { stat } from "node:fs/promises";
import { expect as baseExpect, type Page, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { signIn } from "./session.ts";

// The organization's owner loads a copy of one workspace into an empty one of the same install: on the app whose
// organizations may have several workspaces, as invitation-workspaces.spec.ts.
const BASE = "http://localhost:3107";
test.use({ baseURL: BASE });
const expect = baseExpect.configure({ timeout: 30_000 });

const owner = { name: "Ada", email: "ada@example.com", password: "correct horse battery" };
type Workspace = { organizationId: string; workspaceId: string; name: string };

const step = (page: Page, name: string) => page.locator('li[aria-current="step"]').filter({ has: page.getByRole("heading", { name, exact: true }) });
/** The step takes the focus as it opens, and has nothing axe finds. */
async function opened(page: Page, name: string) {
  await expect(step(page, name).getByRole("heading", { name, exact: true })).toBeFocused();
  expect(await axeViolations(page)).toEqual([]);
}
/** Fills in the password where the page asks for it: not within five minutes of the last time. */
async function confirmed(at: ReturnType<Page["locator"]>, go: string) {
  const password = at.getByLabel("Enter your password to continue");
  const next = at.getByRole("button", { name: go, exact: true });
  await expect.poll(async () => (await password.isVisible()) || (await next.isEnabled())).toBe(true);
  if (await password.isVisible()) await password.fill(owner.password);
  await next.click();
}

// It gives back what it takes: the first workspace is as it was, and its owner back in it. The one it loads into stays: this app deletes none.
test("the owner exports a workspace, then loads the file into an empty one: an upload cut by a reload goes on, and what is left is listed", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signIn(page, owner);
  const mine = () => rpc<Workspace[]>(page, "workspace/mine");
  const from = (await mine()).find((w) => w.name === "Engineering")!;
  const as = ({ organizationId, workspaceId }: Workspace) => ({ "dispand-organization": organizationId, "dispand-workspace": workspaceId });
  const peopleOf = ({ organizationId, workspaceId }: Workspace) =>
    rpc<{ userId: string; email: string }[]>(page, "workspace/people", { organizationId, workspaceId }, as({ organizationId, workspaceId, name: "" }));
  const table = await rpc<{ id: string }>(page, "tables/create", { name: "Copied deals" }, as(from));
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await rpc(page, "workspace/invite", { ...from, email: "zoe@example.test", role: "member" }, as(from));
  // Yan is in it, with an account on this install: the copy says of them what it would of anyone.
  const { token } = await rpc<{ token: string }>(page, "workspace/invite", { ...from, email: "yan@example.test", role: "member" }, as(from));
  await rpc(page, "workspace/registerInvitation", { token, email: "yan@example.test", name: "Yan", password: "yan's own password" });

  // A copy of the first, kept working.
  await page.goto(`/settings/people?w=${from.workspaceId}`);
  await hydrated(page);
  const row = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Load an encrypted copy" }) });
  await expect(row.getByText("This workspace already has tables or agents. Load a copy into an empty workspace.")).toBeVisible();
  await expect(row.getByRole("button", { name: "Load…" })).toBeDisabled();
  await page.getByRole("button", { name: "Download an encrypted copy" }).click();
  const exporting = page.getByRole("dialog", { name: "Download an encrypted copy of Engineering" });
  await exporting.getByRole("button", { name: "Suggest one" }).click();
  const passphrase = await exporting.getByLabel("Passphrase", { exact: true }).inputValue();
  const saved = page.waitForEvent("download");
  await confirmed(exporting, "Download");
  const file = test.info().outputPath("engineering.dispand");
  await (await saved).saveAs(file);
  await exporting.getByRole("button", { name: "Close" }).click();

  await rpc(page, "workspace/create", { name: "Arrivals" }, as(from));
  const into = (await mine()).find((w) => w.name === "Arrivals")!;
  try {
    // Small parts, so that the upload has several: the server's own size is 8 MiB.
    const { size } = await stat(file);
    const part = Math.ceil(size / 4);
    await page.route("**/api/rpc/organization/importStatus", async (route) => {
      const response = await route.fetch();
      const answer = (await response.json()) as { json: { part: number } };
      await route.fulfill({ response, json: { ...answer, json: { ...answer.json, part } } });
    });
    await page.goto(`/settings/people?w=${into.workspaceId}`);
    await hydrated(page);
    await expect(page.getByRole("button", { name: "Load…" })).toBeEnabled();
    expect(await axeViolations(page, "section[aria-labelledby=move-workspace]")).toEqual([]);
    await page.getByRole("button", { name: "Load…" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Load an encrypted copy" })).toBeVisible();

    const chosen = async () => {
      await hydrated(page);
      await page.getByLabel(/^The encrypted copy/).setInputFiles(file);
      await page.getByRole("button", { name: "Continue" }).click();
      await opened(page, "Passphrase");
    };
    expect(await axeViolations(page)).toEqual([]);
    // On a phone: nothing past its edge, each button as wide as its step, the main one first.
    await page.setViewportSize({ width: 390, height: 844 });
    await chosen();
    const [main, other] = await Promise.all(
      ["Continue", "Choose another file"].map((name) => step(page, "Passphrase").getByRole("button", { name }).boundingBox()),
    );
    expect(main!.y).toBeLessThan(other!.y);
    expect(main!.width).toBe(other!.width);
    expect(main!.width).toBeGreaterThan(300);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await page.setViewportSize({ width: 1280, height: 900 });

    // The second half never arrives: the page is reloaded.
    let sent = 0;
    await page.route("**/api/rpc/organization/importPart", (route) => (++sent > 2 ? undefined : route.continue()));
    await page.getByLabel("Enter the passphrase this copy was made with.").fill("not the passphrase");
    await confirmed(step(page, "Passphrase"), "Continue");
    await opened(page, "Upload");
    await expect.poll(() => sent).toBe(3);
    await page.unroute("**/api/rpc/organization/importPart");
    await page.reload();
    await expect(page.getByText("The upload of engineering.dispand stopped before its end. Choose the same file to go on from there.")).toBeVisible();
    const parts: number[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/organization/importPart")) parts.push(request.postDataBuffer()?.length ?? 0);
    });
    await chosen();

    // A wrong passphrase is said once the file is there; the right one asks for no part again.
    await page.getByLabel("Enter the passphrase this copy was made with.").fill("not the passphrase");
    await confirmed(step(page, "Passphrase"), "Continue");
    await expect(page.getByRole("heading", { name: "That passphrase doesn't open this copy." })).toBeFocused();
    expect(parts).toHaveLength(2);
    expect(await axeViolations(page)).toEqual([]);
    await page.getByLabel("Enter the passphrase this copy was made with.").fill(passphrase);
    await confirmed(step(page, "Passphrase"), "Continue");
    await opened(page, "Review");
    expect(parts).toHaveLength(2);
    const review = step(page, "Review");
    await expect(review.getByRole("list", { name: "Arrives working" })).toContainText(/\d+ tables?, with/);
    await expect(review.getByText("1 invitation was still pending: you get a new link to send.")).toBeVisible();
    await expect(review.getByText("Engineering", { exact: true })).toBeVisible();
    await expect(review.getByText("Arrivals", { exact: true })).toBeVisible();
    const who = review.getByRole("region", { name: "People" });
    await expect(who).toContainText("Invited, with a link you send:");
    await expect(who).toContainText("yan@example.test");
    await expect(who).toContainText("Their schedules, and their triggers that start by themselves, stay off until they accept.");
    await expect(who).not.toContainText(/complete account|already/i);
    // At 400% zoom, one column and nothing past the edge.
    await page.setViewportSize({ width: 320, height: 640 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await page.screenshot({ path: test.info().outputPath("review-320.png"), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({ path: test.info().outputPath("review.png"), fullPage: true });

    await review.getByRole("button", { name: "Load", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Load this copy into Arrivals?" });
    expect(await axeViolations(page, "[role=dialog]")).toEqual([]);
    await confirmed(dialog, "Load");
    await expect(page.getByRole("heading", { name: "Engineering has arrived" })).toBeFocused({ timeout: 60_000 });
    // The people other tests added to the workspace come first: the invitation still pending may be past the first five.
    const more = page
      .getByRole("region", { name: "What is left to do" })
      .getByRole("button", { name: /^and \d+ more$/ })
      .first();
    if (await more.isVisible()) await more.click();
    await expect(page.getByText("zoe@example.test: invitation not e-mailed. Send them the link.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy link for zoe@example.test" })).toBeVisible();
    await expect(page.getByText("Yan (yan@example.test): invitation not e-mailed. Send them the link.")).toBeVisible();
    expect((await peopleOf(into)).map((p) => p.email)).toEqual([owner.email]);
    await expect(page.getByText(/^Each person signs in once\./)).toBeVisible();
    expect(await axeViolations(page)).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("done.png"), fullPage: true });

    expect(errors).toEqual([]);
    // It is there, and its members are told.
    const tables = await rpc<{ name: string }[]>(page, "tables/list", undefined, as(into));
    expect(tables.map((t) => t.name)).toContain("Copied deals");
    await page.goto(`/inbox?w=${into.workspaceId}`);
    await hydrated(page);
    const notice = page.getByRole("article", { name: /Ada loaded Engineering from a copy on .+, including your private conversations\./ });
    await expect(notice.getByRole("link", { name: "How moving a workspace works" })).toBeVisible();
  } finally {
    // None is still answering as the test ends.
    await page.unrouteAll({ behavior: "wait" });
    // Loaded, it has the first one's name: another spec finds that one by it.
    await rpc(page, "workspace/rename", { name: into.name }, as(into));
    await rpc(page, "tables/delete", { id: table.id }, as(from));
    const yan = (await peopleOf(from)).find((p) => p.email === "yan@example.test")!;
    await rpc(page, "workspace/removePerson", { organizationId: from.organizationId, workspaceId: from.workspaceId, userId: yan.userId }, as(from));
    await page.goto(`/settings/people?w=${from.workspaceId}`);
    await hydrated(page);
  }
});
