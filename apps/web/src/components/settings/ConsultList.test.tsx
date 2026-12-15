// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../../test/jsdom-shims.ts";
import { ConsultList, type ConsultEntry, type ConsultMode } from "./ConsultList.tsx";

afterEach(cleanup);

const agents = [
  { id: "agent_self", name: "Product owner", bundles: ["data"] },
  { id: "agent_arch", name: "Architect", bundles: ["data"] },
  { id: "agent_sec", name: "Security", bundles: [] },
  { id: "agent_admin", name: "Admin", bundles: ["data", "configure"] },
  // A Stem on this side: nothing consults a Stem, so it is never offered.
  { id: "agent_stem", name: "Stem", bundles: ["data"], builtIn: "assistant" },
];

function Harness({
  initial,
  mode: initialMode = "whitelist",
  others = agents,
  onChange = () => {},
  onMode = () => {},
  bundles = ["data"],
}: {
  bundles?: string[];
  initial: ConsultEntry[];
  mode?: ConsultMode;
  others?: typeof agents;
  onChange?: (e: ConsultEntry[]) => void;
  onMode?: (m: ConsultMode) => void;
}) {
  const [entries, setEntries] = useState(initial);
  const [mode, setMode] = useState(initialMode);
  return (
    <ConsultList
      agentId="agent_self"
      bundles={bundles}
      mode={mode}
      entries={entries}
      agents={others}
      onModeChange={(m) => {
        setMode(m);
        onMode(m);
      }}
      onChange={(e) => {
        setEntries(e);
        onChange(e);
      }}
    />
  );
}

describe("ConsultList", () => {
  test("disabled with an empty list: the agent asks no agents", () => {
    render(<Harness initial={[]} mode="disabled" />);
    expect(screen.getByRole("radio", { name: /^Disabled/ })).toHaveProperty("checked", true);
    expect(screen.getByText("This agent doesn't ask agents.")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  test("disabled with a list kept: the picks show greyed and read-only, with how to use them again", () => {
    render(<Harness initial={[{ agentId: "agent_arch" }]} mode="disabled" />);
    expect(screen.getByText("Architect")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove Architect" })).toBeNull();
    expect(screen.getByText("Turn on Whitelist to use these again.")).toBeTruthy();
  });

  test("auto: every agent that doesn't change the workspace, with the count loaded", () => {
    render(<Harness initial={[{ agentId: "agent_arch" }]} mode="auto" />);
    expect(screen.getByText("Any agent of this workspace that doesn't change it")).toBeTruthy();
    expect(screen.getByText("2 agents offered.")).toBeTruthy();
    expect(screen.queryByText(/^Only the first 50/)).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  test("auto above 50 agents: only the first 50 are offered", () => {
    const many = [agents[0]!, ...Array.from({ length: 51 }, (_, i) => ({ id: `agent_${i}`, name: `Agent ${i}`, bundles: ["data"] }))];
    render(<Harness initial={[]} mode="auto" others={many} />);
    expect(screen.getByText("50 agents offered.")).toBeTruthy();
    expect(screen.getByText("Only the first 50 are offered. Pick them instead.")).toBeTruthy();
  });

  test("whitelist with an empty list: no agents, and the add picker leaves out agents that change the workspace, and itself", async () => {
    render(<Harness initial={[]} />);
    expect(screen.getByText("It can steer this agent with its questions, and its answers may quote what it reads in tables this agent can't.")).toBeTruthy();
    expect(screen.getByText("No agents.")).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("combobox", { name: "Add an agent to consult" }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Architect", "Security"]);
  });

  test("whitelist: one row per pick with Remove and no switch; an agent that changes the workspace shows inactive", async () => {
    const seen = vi.fn();
    render(<Harness initial={[{ agentId: "agent_admin" }]} onChange={seen} />);
    const user = userEvent.setup();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByText(/^Inactive:/).closest("li")!.textContent).toContain("Admin");
    await user.click(screen.getByRole("combobox", { name: "Add an agent to consult" }));
    await user.click(screen.getByRole("option", { name: "Architect" }));
    expect(seen).toHaveBeenLastCalledWith([{ agentId: "agent_admin" }, { agentId: "agent_arch" }]);
    await user.click(screen.getByRole("button", { name: "Remove Admin" }));
    expect(seen).toHaveBeenLastCalledWith([{ agentId: "agent_arch" }]);
  });

  test("a pick whose agent is gone shows by its id, and can be removed", async () => {
    const seen = vi.fn();
    render(<Harness initial={[{ agentId: "agent_gone" }]} onChange={seen} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Remove agent_gone" }));
    expect(seen).toHaveBeenLastCalledWith([]);
  });

  test("an agent that changes the workspace: every agent, whether it changes it or not, never a Stem", async () => {
    render(<Harness initial={[{ agentId: "agent_arch" }]} mode="auto" bundles={["data", "configure"]} />);
    expect(screen.getByText("Any agent of this workspace")).toBeTruthy();
    expect(screen.getByText("3 agents offered.")).toBeTruthy();
    cleanup();
    render(<Harness initial={[{ agentId: "agent_arch" }]} bundles={["configure"]} />);
    expect(screen.queryByText(/^Inactive:/)).toBeNull();
    await userEvent.setup().click(screen.getByRole("combobox", { name: "Add an agent to consult" }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Security", "Admin"]);
  });

  test("the mode control switches between the three modes and keeps the picks", async () => {
    const seen = vi.fn();
    render(<Harness initial={[{ agentId: "agent_arch" }]} onMode={seen} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: /^Auto/ }));
    expect(seen).toHaveBeenLastCalledWith("auto");
    await user.click(screen.getByRole("radio", { name: /^Whitelist/ }));
    expect(screen.getByRole("button", { name: "Remove Architect" })).toBeTruthy();
  });
});
