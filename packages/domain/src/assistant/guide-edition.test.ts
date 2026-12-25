import { expect, test } from "vitest";
import { GUIDE } from "./guide.ts";
import { PLATFORM_SKILL_FILES, setGuideEdition } from "./skill.ts";

// Its own file: the edition is the process's, and this test changes it.
const paths = () => PLATFORM_SKILL_FILES.map((f) => f.path);

test("the guide is the self-hosted edition unless the install chooses another, and Stem's skill reads the same", () => {
  expect(GUIDE.some((p) => p.path === "self-hosting/install")).toBe(true);
  expect(paths()).toContain("dispand-guide/pages/self-hosting/install.md");

  setGuideEdition("hosted");

  expect(GUIDE.length).toBeGreaterThan(50);
  expect(GUIDE.some((p) => p.path.startsWith("self-hosting/"))).toBe(false);
  expect(paths().some((p) => p.startsWith("dispand-guide/pages/self-hosting/"))).toBe(false);
  expect(paths()).toContain("dispand-guide/pages/agents/stem.md");
});
