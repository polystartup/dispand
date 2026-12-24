// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test } from "vitest";
import { formatters, useFormat } from "./format.ts";
import { createI18n } from "./i18n.ts";

afterEach(cleanup);

function Sample() {
  const format = useFormat();
  return <p>{`${format.date(new Date(2026, 0, 15), { dateStyle: "long" })} | ${format.number(1234.5)}`}</p>;
}

test("with French chosen on an English browser, a date and a number render in French", () => {
  expect(navigator.language).toMatch(/^en/);
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <Sample />
    </I18nextProvider>,
  );
  expect(screen.getByText(/janvier/).textContent).toBe("15 janvier 2026 | 1 234,5");
});

test("in English, the same date and number render in English", () => {
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <Sample />
    </I18nextProvider>,
  );
  expect(screen.getByText(/January/).textContent).toBe("January 15, 2026 | 1,234.5");
});

test("a list reads as one phrase in the page's language, with three items too", () => {
  expect(formatters("en").list(["a", "b", "c"])).toBe("a, b, and c");
  expect(formatters("fr").list(["a", "b", "c"])).toBe("a, b et c");
});

test("a choice reads with or, and a duration in the page's units", () => {
  expect(formatters("en").listOr(["a", "b", "c"])).toBe("a, b, or c");
  expect(formatters("fr").listOr(["a", "b"])).toBe("a ou b");
  function Elapsed() {
    const { duration } = useFormat();
    return <p>{[duration(new Date(0), new Date(5000)), duration(new Date(0), new Date(184000)), duration(new Date(0), new Date(3720000))].join("|")}</p>;
  }
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <Elapsed />
    </I18nextProvider>,
  );
  expect(screen.getByText(/min/).textContent).toBe("5 s|3 min 4 s|1 h 2 min");
});

test("money: a limit without cents when whole, spend always with cents, and less than a cent said so, in each language", () => {
  function Amounts() {
    const { money } = useFormat();
    return <p>{[money.limit(1000), money.limit(984), money.spend(152_660_000), money.spend(4_000), money.spend(0)].join("|")}</p>;
  }
  render(<Amounts />);
  expect(screen.getByText(/\$/).textContent).toBe("$10|$9.84|$152.66|less than $0.01|$0.00");
  cleanup();
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <Amounts />
    </I18nextProvider>,
  );
  // French puts a narrow no-break space before "$US".
  expect(screen.getByText(/\$US/).textContent.replace(/\s/g, " ")).toBe("10 $US|9,84 $US|152,66 $US|moins de 0,01 $US|0,00 $US");
});

test("French writes the first of a month 1er, in dates and in dates with a time, and English does not", () => {
  const first = new Date(2026, 0, 1, 9, 5);
  const fr = formatters("fr");
  expect(fr.date(first, { day: "numeric", month: "long" })).toBe("1er janvier");
  expect(fr.date(first)).toBe("1er janv. 2026");
  expect(fr.dateTime(first)).toMatch(/^1er janv\. 2026/);
  expect(fr.dateTimeSeconds(first)).toMatch(/^1er janv\. 2026/);
  expect(fr.date(new Date(2026, 0, 11))).toBe("11 janv. 2026");
  expect(formatters("en").date(first, { day: "numeric", month: "long" })).toBe("January 1");
});

test("in French, the first of a month is 1er, after a weekday too", () => {
  const first = new Date(2026, 0, 1, 9, 5);
  const opts = { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" } as const;
  expect(formatters("fr").dateTime(first, opts)).toMatch(/^\p{L}+\. 1er /u);
  expect(formatters("fr").date(first, { dateStyle: "medium" })).toMatch(/^1er /);
  expect(formatters("fr").date(new Date(2026, 0, 11), opts)).not.toContain("1er");
});
