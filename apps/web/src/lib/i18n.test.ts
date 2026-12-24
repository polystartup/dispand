import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { I18nextProvider, useTranslation } from "react-i18next";
import { expect, onTestFinished, test } from "vitest";
import { acceptedLanguages, createI18n, detectLanguage, resolveLanguage, resources, withShellMessages } from "./i18n.ts";

test("the first of English or French in the browser's order wins, else English", () => {
  expect(detectLanguage(["fr-CA", "en"])).toBe("fr");
  expect(detectLanguage(["de", "en-GB"])).toBe("en");
  expect(detectLanguage(["de"])).toBe("en");
  expect(detectLanguage([])).toBe("en");
});

test("Accept-Language is ordered by quality, and q=0 is dropped", () => {
  expect(acceptedLanguages("fr-CA,fr;q=0.9")).toEqual(["fr-CA", "fr"]);
  expect(acceptedLanguages("en;q=0.5, fr;q=1")).toEqual(["fr", "en"]);
  expect(acceptedLanguages("fr;q=0, en")).toEqual(["en"]);
  expect(acceptedLanguages(null)).toEqual([]);
  expect(detectLanguage(acceptedLanguages("en;q=0.5, fr;q=1"))).toBe("fr");
  expect(detectLanguage(acceptedLanguages("fr;q=0, en"))).toBe("en");
});

test("a saved language wins over the browser's", () => {
  expect(resolveLanguage("fr", "en")).toBe("fr");
  expect(resolveLanguage("en", "fr-FR,fr")).toBe("en");
  expect(resolveLanguage(null, "fr-FR,fr")).toBe("fr");
  expect(resolveLanguage(undefined, null)).toBe("en");
});

test("a key missing in French renders the English text", () => {
  const i18n = createI18n("fr");
  // The bundled resources are shared by every instance: take the key back out.
  onTestFinished(() => void delete (resources.en.common as Record<string, unknown>).onlyInEnglish);
  i18n.addResource("en", "common", "onlyInEnglish", "Only in English");
  expect(i18n.t("onlyInEnglish" as never)).toBe("Only in English");
  expect(i18n.t("actions.cancel")).toBe("Annuler");
});

test("two renders at once in different languages share nothing", async () => {
  const fr = createI18n("fr");
  const en = createI18n("en");
  const Cancel = () => createElement("p", null, useTranslation().t("actions.cancel"));
  const page = (i18n: typeof fr) => renderToString(createElement(I18nextProvider, { i18n }, createElement(Cancel)));
  const [french, english] = await Promise.all([Promise.resolve().then(() => page(fr)), Promise.resolve().then(() => page(en))]);
  expect([french, english]).toEqual(["<p>Annuler</p>", "<p>Cancel</p>"]);
  // A language changed for one page (a saved choice) leaves the other's.
  await fr.changeLanguage("en");
  await en.changeLanguage("fr");
  expect([page(fr), page(en)]).toEqual(["<p>Cancel</p>", "<p>Annuler</p>"]);
});

/** Every key of a resource, plural forms included, as dotted paths. */
const keys = (value: unknown, prefix = ""): string[] =>
  typeof value === "object" && value ? Object.entries(value).flatMap(([k, v]) => keys(v, `${prefix}${k}.`)) : [prefix.slice(0, -1)];

test("French has every English key of each namespace, and nothing more", () => {
  expect(Object.keys(resources.fr).sort()).toEqual(Object.keys(resources.en).sort());
  for (const ns of Object.keys(resources.en) as (keyof typeof resources.en)[]) {
    expect(keys(resources.fr[ns]).sort(), ns).toEqual(keys(resources.en[ns]).sort());
  }
});

test("the built-in agent is named Stem in both languages, from the messages its prompts read", () => {
  expect(createI18n("en").t("messages:agent.assistant.name")).toBe("Stem");
  expect(createI18n("fr").t("messages:agent.assistant.name")).toBe("Stem");
});

test("a shell's messages add their keys and never replace a public text or section", () => {
  const catalog = { workspace: { managerOnly: "Public" }, plain: "Text" };
  const merged = withShellMessages(catalog, {
    "fixture.entry": "Entry",
    "fixture.nested.deep": "Deep",
    "workspace.managerOnly": "Shell",
    "workspace.other": "Other",
    workspace: "Section",
    "plain.under": "Under a text",
    "": "Empty",
    "a..b": "Empty segment",
    "__proto__.polluted": "Polluted",
  });
  expect(merged).toEqual({
    workspace: { managerOnly: "Public", other: "Other" },
    plain: "Text",
    fixture: { entry: "Entry", nested: { deep: "Deep" } },
  });
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  // A copy: the catalog the domain reads stays as it was.
  expect(catalog).toEqual({ workspace: { managerOnly: "Public" }, plain: "Text" });
  expect(withShellMessages(catalog)).toEqual(catalog);
});

test("French texts say what they mean: the accepted checkbox words, the button's name, and what is paused", () => {
  const t = createI18n("fr").getFixedT("fr") as unknown as (key: string, options?: object) => string;
  expect(t("harnesses:move.bypass", { to: "studio", names: "Claude" })).toBe(
    "Sur le runner studio, réglez allowBypass sur true pour ce qui tourne en mode bypass : Claude.",
  );
  expect(t("runs:credential.workspace")).toBe("Clé de l’espace de travail");
  expect(t("questions:checkpoint.text.schedule", { count: 100 })).toContain("Ce travail est en pause");
  expect(t("questions:asked.checkpoint.schedule", { count: 3 })).toBe("Point de contrôle, travail en pause : une planification avait mené à 3 Jobs");
  expect(t("questions:asked.checkpoint.chat", { count: 1 })).toBe(
    "Point de contrôle, travail en pause : votre message dans une conversation avait mené à 1 Job",
  );
  expect(t("plugins:update.says.primitive")).toBe("Changer si elle enregistre chaque changement de ses lignes");
});

test('French dates read as dates: budget states, "le" before a date, plural and schedule words', () => {
  const t = createI18n("fr").getFixedT("fr") as unknown as (key: string, options?: object) => string;
  expect(t("spending:budgets.under", { reset: t("spending:budgets.on", { date: "1er janvier" }) })).toBe("Sous le budget · remise à zéro le 1er janvier");
  expect(t("spending:budgets.reached", { reset: t("spending:budgets.midnight") })).toBe("Atteint · en pause, reprise à minuit");
  expect(t("runs:page.started", { when: "1er janv." })).toBe("Démarrée le 1er janv.");
  expect(t("data:retype.convertedCleared", { count: 1, cleared: 1 })).toBe("1 valeur sera convertie. Valeurs non convertibles, donc effacées : 1.");
  expect(t("workflows:describeSchedule.weekly", { weekday: t("workflows:schedule.weekday.1"), time: "09:00" })).toBe("Chaque lundi à 09:00");
  expect(t("workflows:describeSchedule.monthly", { day: 1, time: "09:00" })).toBe("Chaque mois, jour 1, à 09:00");
  expect(t("spending:usage.tokensTotal", { total: 0 })).toBe("Jetons traités : 0");
});

test("French uses one word per thing: the manager role, a poll, tokens, the setup code, a subscription's enrolment", () => {
  const t = createI18n("fr").getFixedT("fr") as unknown as (key: string, options?: object) => string;
  expect(t("chat:setup.pickManager")).toBe("Choisir un gestionnaire");
  expect(t("tools:pollable.title")).toBe("Ce que les interrogations peuvent lire");
  expect(t("spending:mine.removedNote")).toContain("sous Jetons");
  expect(t("auth:reset.wrongCode")).toBe("Le code d’installation est incorrect.");
  expect(t("harnesses:subscription.start")).toBe("Inscrire mon abonnement");
  expect(t("questions:setup.entry", { title: "X" })).toBe("Mise en place : X");
  expect(t("questions:setup.finished")).toBe("Il ne vous reste rien à faire dans cette mise en place.");
  expect(t("questions:setup.loadFailed")).toBe("Impossible de charger vos mises en place.");
  expect(t("spending:shares.brief", { tokens: 5, value: "$1", range: "7 jours" })).toBe("5 jetons · $1 au prix catalogue · 7 jours");
});

test('no French text calls the manager role "responsable"', () => {
  const all = Object.values(resources.fr).flatMap((ns) => JSON.stringify(ns).match(/responsable/gi) ?? []);
  expect(all).toEqual([]);
});

test("French texts fit their place: a refused status, a short provider filter, a colon with its space", () => {
  const t = createI18n("fr").getFixedT("fr") as unknown as (key: string, options?: object) => string;
  expect(t("common:status.refused")).toBe("refusé");
  expect(t("spending:usage.allProviders")).toBe("Tous");
  expect(t("agents:spending.otherLine", { name: "Budget", state: "atteint" })).toBe("Budget : atteint");
  expect(t("tools:settings.needed", { settings: "Email address et App password" })).toContain("À saisir pour l’utiliser : Email address et App password.");
});
