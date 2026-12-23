// @vitest-environment jsdom
import { STARTERS } from "@dispand/domain/assistant/starters";
import { cleanup, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import en from "../locales/en/chat.json";
import fr from "../locales/fr/chat.json";
import { ChatSessionsContext } from "./chat-sessions-context.ts";
import type { ChatSessions } from "./chat-sessions.tsx";

const navigate = vi.fn();
vi.mock("@tanstack/react-router", async (actual) => ({ ...(await actual<object>()), useNavigate: () => navigate }));
const { useReadyMadeLink } = await import("./ready-made.ts");

const newAssistantConversation = vi.fn();
const sessions = { newAssistantConversation } as unknown as ChatSessions;
const wrapper = ({ children }: { children: ReactNode }) => createElement(ChatSessionsContext.Provider, { value: sessions }, children);

afterEach(() => {
  cleanup();
  navigate.mockReset();
  newAssistantConversation.mockReset();
});

test("every ready-made setup has its title in English and French", () => {
  for (const words of [en, fr]) expect(Object.keys(words.readyMade).sort()).toEqual(STARTERS.map((s) => s.id).sort());
});

test("a setup's link opens a new conversation with its words, then leaves the address", () => {
  renderHook(() => useReadyMadeLink("weekly-summary", { run: "run_1" }), { wrapper });
  expect(newAssistantConversation).toHaveBeenCalledWith(undefined, "Set up the ready-made setup “Weekly business summary” (weekly-summary).");
  expect(navigate).toHaveBeenCalledWith({ to: "/assistant", search: { run: "new" }, replace: true });
});

test("an unknown id does nothing but leave the address, the rest of it kept", () => {
  renderHook(() => useReadyMadeLink("nope", { run: "run_1", agent: "agt_1" }), { wrapper });
  expect(newAssistantConversation).not.toHaveBeenCalled();
  expect(navigate).toHaveBeenCalledWith({ to: "/assistant", search: { run: "run_1", agent: "agt_1", trigger: undefined }, replace: true });
});

test("no link, nothing done", () => {
  renderHook(() => useReadyMadeLink(undefined, {}), { wrapper });
  expect(navigate).not.toHaveBeenCalled();
});
