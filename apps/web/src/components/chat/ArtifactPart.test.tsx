// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
// What the frame does with the code is the browser tests' to check: here, whether there is one.
const write = vi.fn();
const widget = { ended: false, write, end: async () => ({ blank: false }) };
vi.mock("generative-frame/react", () => ({ useThemeTokens: () => ({}), useWidget: () => ({ ref: () => {}, widget }) }));
const { fake } = await import("../../test/fake-api.ts");
const { ArtifactPart } = await import("./ArtifactPart.tsx");

/** Scrolls every card into view. */
let scrollTo: () => void;
beforeEach(() => {
  const watching = new Set<() => void>();
  scrollTo = () => act(() => watching.forEach((seen) => seen()));
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private seen: () => void;
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        this.seen = () => callback([{ isIntersecting: true }]);
      }
      observe() {
        watching.add(this.seen);
      }
      disconnect() {
        watching.delete(this.seen);
      }
    },
  );
  fake.artifacts.get.mockResolvedValue({ code: "<p>Chart</p>" } as never);
  fake.artifacts.setConsent.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function show(client = createQueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const Part = ArtifactPart as unknown as React.ComponentType<{ result: object }>;
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={client}>
        <Part result={{ kind: "artifact", artifactId: "art", title: "Chart", format: "html", size: 12 }} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

test("an artifact its reader once ran runs by itself, only once in view, and Stop ends it for good", async () => {
  fake.artifacts.consent.mockResolvedValue(true);
  show();
  expect(fake.artifacts.consent).not.toHaveBeenCalled();
  scrollTo();
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith("<p>Chart</p>"));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  await screen.findByRole("button", { name: "Run" });
  expect(screen.queryByRole("button", { name: "Expand" })).toBeNull();
  expect(fake.artifacts.setConsent.mock.calls[0]![0]).toEqual({ id: "art", given: false });
});

test("one its reader never ran reads nothing of its code until they click Run, and a choice not saved says so", async () => {
  fake.artifacts.consent.mockResolvedValue(false);
  fake.artifacts.setConsent.mockRejectedValue(new Error("offline"));
  show();
  scrollTo();
  fireEvent.click(await screen.findByRole("button", { name: "Run" }));
  expect(fake.artifacts.get).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Run" }));
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  expect(fake.artifacts.setConsent.mock.calls[0]![0]).toEqual({ id: "art", given: true });
  expect((await screen.findByRole("alert")).textContent).toContain("wasn't saved");
});

test("coming back to the chat asks the server again: one stopped on another device since doesn't run", async () => {
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  fake.artifacts.consent.mockResolvedValueOnce(true).mockResolvedValue(false);
  show(client);
  scrollTo();
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  cleanup();
  await new Promise((done) => setTimeout(done));
  show(client);
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  scrollTo();
  await screen.findByRole("button", { name: "Run" });
  expect(write).toHaveBeenCalledOnce();
});

test("Stop clicked while Run is still being saved is saved after it", async () => {
  fake.artifacts.consent.mockResolvedValue(false);
  let runSaved = () => {};
  fake.artifacts.setConsent.mockImplementationOnce(() => new Promise<undefined>((resolve) => (runSaved = () => resolve(undefined))));
  show();
  scrollTo();
  fireEvent.click(await screen.findByRole("button", { name: "Run" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Run" }));
  await vi.waitFor(() => expect(fake.artifacts.setConsent).toHaveBeenCalledOnce());
  fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
  await screen.findByRole("button", { name: "Run" });
  expect(fake.artifacts.setConsent).toHaveBeenCalledOnce();
  runSaved();
  await vi.waitFor(() => expect(fake.artifacts.setConsent).toHaveBeenCalledTimes(2));
  expect(fake.artifacts.setConsent.mock.calls[1]![0]).toEqual({ id: "art", given: false });
});

test("a Stop that isn't saved says so, and can be tried again without running the artifact", async () => {
  fake.artifacts.consent.mockResolvedValue(true);
  fake.artifacts.setConsent.mockRejectedValueOnce(new Error("offline"));
  show();
  scrollTo();
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect((await screen.findByRole("alert")).textContent).toContain("may run again");
  expect(screen.queryByRole("button", { name: "Expand" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  await screen.findByRole("button", { name: "Run" });
  await vi.waitFor(() => expect(fake.artifacts.setConsent).toHaveBeenCalledTimes(2));
  expect(fake.artifacts.setConsent.mock.calls[1]![0]).toEqual({ id: "art", given: false });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(write).toHaveBeenCalledOnce();
});

test("coming back while Stop is still being saved waits for it before asking the server", async () => {
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  let given = true;
  fake.artifacts.consent.mockImplementation(async () => given);
  let stopSaved = () => {};
  fake.artifacts.setConsent.mockImplementationOnce(
    () =>
      new Promise<undefined>((resolve) => {
        stopSaved = () => {
          given = false;
          resolve(undefined);
        };
      }),
  );
  show(client);
  scrollTo();
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  await vi.waitFor(() => expect(fake.artifacts.setConsent).toHaveBeenCalledOnce());
  cleanup();
  await new Promise((done) => setTimeout(done));
  show(client);
  scrollTo();
  await act(() => new Promise((done) => setTimeout(done, 20)));
  expect(fake.artifacts.consent).toHaveBeenCalledOnce();
  stopSaved();
  await screen.findByRole("button", { name: "Run" });
  expect(write).toHaveBeenCalledOnce();
});
