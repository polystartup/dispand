import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { asData } from "@dispand/runner-protocol";
import { z } from "zod";
import { foldText } from "../data/file-text.ts";
import { openTables, tableMark, tellTables } from "../data/table-access.ts";
import type { Db } from "../db/client.ts";
import { attachments, attachmentTexts, rows, tables } from "../db/schema.ts";
import { errorKind } from "../log.ts";
import { inSpan, meter, tracer } from "../telemetry/index.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "./call.ts";
import type { Rights } from "./rights.ts";

// `files_search`: a Job finds, by their words, the documents a row holds in the tables it may read now: files `files_read`
// would give it, and no other. The text was read before (`data/file-text.ts`); names and passages are outside text.

/** The row is of the attachment's table, and a files cell of it holds the attachment's id (a text cell is no list, as for the sweep). */
const holdsFile = sql`${rows.tableId} = ${attachments.tableId}
  and jsonb_path_exists(${rows.values}, 'strict $.* ? (@.type() == "array")[*] ? (@ == $id)', jsonb_build_object('id', ${attachments.id}))`;
/** Some row of the attachment's table holds it. */
const referenced = sql`exists (select 1 from ${rows} where ${holdsFile})`;

const traces = tracer("files");
const counts = meter("files");

const MAX_FILES = 20;
const MAX_PASSAGES = 3;
const MAX_PASSAGE_CHARS = 300;

export const SearchFilesInput = z.strictObject({ query: z.string().max(500), tableId: z.string().min(1).max(64).optional() });
type Search = z.infer<typeof SearchFilesInput>;

export const SEARCH_FILES_DESCRIPTION =
  "Searches the text of the documents kept in Files fields of the tables you work on: text files, PDFs, Word and Excel files. Give words (they match in English and French, with or without accents; quote a phrase, put - before a word to exclude it; a phrase may be missed far into a long document, and an excluded word may still show when it is a common word in one of the languages: search single words then) and optionally a table id. Answers at most 20 files, best first, each with its attachment id, its row and table, its name and up to three short passages. Read a whole file with files_read.";

const NONE = "No document matches.";
const WAIT = "Some documents are still being read: try again in a minute.";
const UNSEARCHABLE = "These words can't be searched: use at least one word of two letters or more.";

/** The table a search names; `null` when it is none of the workspace's, so an agent on every table is refused it too. */
export async function searchedTable(db: Db, workspaceId: string, input: unknown): Promise<(string | null)[]> {
  const { tableId } = input as Search;
  if (tableId === undefined) return [];
  const [table] = await db
    .select({ id: tables.id })
    .from(tables)
    .where(and(eq(tables.id, tableId), eq(tables.workspaceId, workspaceId)));
  return [table?.id ?? null];
}

/** Its Audit row's details, beside the table the call named: how many files it found, never the words, a name or a passage. */
export const searchFilesDetails = (_input: unknown, output: unknown) => (output ? { found: (output as { found: number }).found } : {});

/** A language the texts are indexed in, with what the query looks for in it. */
type Language = { config: "english" | "french"; terms: string };

/** The languages `query` (folded) has a word to look for in: one of stop words or excluded words alone would match every file. */
async function languagesOf(db: Db, query: string): Promise<Language[]> {
  const result = await db.execute(
    sql`select querytree(websearch_to_tsquery('english', ${query})) as english, querytree(websearch_to_tsquery('french', ${query})) as french`,
  );
  const [terms] = (result as unknown as { rows: Record<Language["config"], string>[] }).rows;
  return (["english", "french"] as const).map((config) => ({ config, terms: terms![config] })).filter(({ terms }) => terms !== "" && terms !== "T");
}

type Match = { id: string; table_id: string; row_id: string; name: string; english: number; french: number };

/** The files that match in either language, best first, each with a row that holds it. */
async function matching(db: Db, workspaceId: string, scope: ReturnType<typeof inTables>, query: string, languages: Language[]): Promise<Match[]> {
  const vectors = { english: attachmentTexts.vectorEn, french: attachmentTexts.vectorFr };
  const asked = (config: Language["config"]) => sql`websearch_to_tsquery(${config}::regconfig, ${query})`;
  const rank = (config: Language["config"]) => (languages.some((l) => l.config === config) ? sql`ts_rank(${vectors[config]}, ${asked(config)})` : sql`0::real`);
  const matches = sql.join(
    languages.map(({ config }) => sql`${vectors[config]} @@ ${asked(config)}`),
    sql` or `,
  );
  // Ranked first (`offset 0` keeps it whole), under the name `holdsFile` reads: a table's rows are then read only for the best files, until enough are held.
  const result = await db.execute(sql`
    select "attachments".id, "attachments".table_id, held.row_id, "attachments".name, "attachments".english, "attachments".french
    from (
      select *, greatest(english, french) as rank from (
        select ${attachments.id}, ${attachments.tableId}, ${attachments.name}, ${attachments.createdAt}, ${rank("english")} as english, ${rank("french")} as french
        from ${attachments} join ${attachmentTexts} on ${attachmentTexts.attachmentId} = ${attachments.id}
        where ${and(eq(attachments.workspaceId, workspaceId), scope)} and (${matches})
      ) ranked order by rank desc, created_at desc, id offset 0
    ) "attachments"
    cross join lateral (select ${rows.id} as row_id from ${rows} where ${holdsFile} limit 1) held
    order by "attachments".rank desc, "attachments".created_at desc, "attachments".id
    limit ${MAX_FILES}`);
  return (result as unknown as { rows: Match[] }).rows;
}

/** The files of the tables a Job may read (`rights`), or of the one it names, checked by the caller. */
const inTables = (rights: Rights, tableId: string | undefined) =>
  tableId !== undefined
    ? eq(attachments.tableId, tableId)
    : rights.tables === "all"
      ? isNotNull(attachments.tableId)
      : inArray(attachments.tableId, rights.tables);

// What `ts_headline` puts around a word and between passages: private-use characters, taken out of the text first.
const [START, STOP, NEXT] = ["\uE000", "\uE001", "\uE002"];
const HEADLINE = `MaxFragments=${MAX_PASSAGES}, MaxWords=30, MinWords=10, StartSel=${START}, StopSel=${STOP}, FragmentDelimiter=${NEXT}`;

/** `text` folded one character at a time, each keeping its place: one that would fold to another length stays. `<` and `>` go, so no tag is taken out. */
const foldInPlace = (text: string) =>
  text.replace(/[A-Z<>\u0080-\u{10FFFF}]/gu, (c) => {
    if (c === "<" || c === ">") return " ";
    const folded = foldText(c);
    return folded.length === c.length ? folded : c;
  });

/**
 * The passages of `text` around the words looked for. PostgreSQL finds them in the folded text, as the words are, where
 * "echeance" is "échéance"; they are then taken from the text as it was written, at the same place.
 */
async function passagesOf(db: Db, text: string, { config, terms }: Language): Promise<string[]> {
  // At most 30 marks in a row: composing a long run of them takes quadratic time, and no writing uses more.
  const written = text
    .replace(/\p{M}{31,}/gu, (run) => [...run].slice(0, 30).join(""))
    .normalize("NFC")
    .replace(/[\uE000-\uE002]/g, " ");
  // A space in every run of 50 characters, each kept at its length: `ts_headline` reads a long word in quadratic time.
  const folded = foldInPlace(written).replace(/(\S{49})(\S)/gu, (_, run: string, last: string) => run + " ".repeat(last.length));
  // Any of the words: words far apart are each shown, where all of them together would show none.
  const any = terms.replaceAll(" & ", " | ");
  const result = await db.execute(sql`select ts_headline(${config}::regconfig, ${folded}, ${any}::tsquery, ${HEADLINE}) as found`);
  let from = 0;
  return (result as unknown as { rows: { found: string }[] }).rows[0]!.found.split(NEXT).map((fragment) => {
    const plain = fragment.replaceAll(START, "").replaceAll(STOP, "");
    const at = folded.indexOf(plain, from);
    from = Math.max(at, from);
    const source = at === -1 ? plain : written.slice(at, at + plain.length);
    let i = 0;
    const marked = fragment
      .replace(/[^\uE000\uE001]+/g, (part) => source.slice(i, (i += part.length)))
      .replace(/\s+/g, " ")
      .trim();
    // Cut around the first word found.
    const start = Math.max(0, Math.min(marked.indexOf(START) - 100, marked.length - MAX_PASSAGE_CHARS));
    return marked
      .slice(start, start + MAX_PASSAGE_CHARS)
      .toWellFormed()
      .replaceAll(START, "«")
      .replaceAll(STOP, "»");
  });
}

/** Whether a row of these tables holds a file whose text isn't read yet. */
async function stillReading(db: Db, workspaceId: string, scope: ReturnType<typeof inTables>): Promise<boolean> {
  const waiting = await db
    .select({ id: attachments.id })
    .from(attachments)
    .leftJoin(attachmentTexts, eq(attachmentTexts.attachmentId, attachments.id))
    .where(and(eq(attachments.workspaceId, workspaceId), scope, isNull(attachmentTexts.attachmentId), referenced))
    .limit(1);
  return waiting.length > 0;
}

/** `rights` are the Job's as this call read them, and hold `data` and the table the input names (`callPlatformTool`). */
export function searchFilesTool({ db }: PlatformApp, job: JobIdentity, input: Search, rights: Rights): Promise<ToolResult> {
  const attributes = { "dispand.job.id": job.runId, "dispand.files.one_table": input.tableId !== undefined };
  let result = "failed";
  return inSpan(traces, "files.search", attributes, errorKind, async (span): Promise<ToolResult> => {
    try {
      const query = foldText(input.query);
      const languages = await languagesOf(db, query);
      if (languages.length === 0) {
        result = "unsearchable";
        return { ok: false, error: UNSEARCHABLE };
      }
      // Of the tables it may open now: one only managers open, for a Job that works for a manager only.
      const caller = { type: "job" as const, runId: job.runId, workspaceId: job.workspaceId };
      const open = db
        .select({ id: tables.id })
        .from(tables)
        .where(and(eq(tables.workspaceId, job.workspaceId), await openTables(db, caller)));
      const scope = and(inTables(rights, input.tableId), inArray(attachments.tableId, open))!;
      const files = [];
      for (const match of await matching(db, job.workspaceId, scope, query, languages)) {
        const [kept] = await db.select({ text: attachmentTexts.text }).from(attachmentTexts).where(eq(attachmentTexts.attachmentId, match.id));
        // Removed since it matched.
        if (!kept) continue;
        // In the language it matches best.
        const language = languages.reduce((a, b) => (match[b.config] > match[a.config] ? b : a));
        const passages = await passagesOf(db, kept.text, language);
        files.push({ attachmentId: match.id, tableId: match.table_id, rowId: match.row_id, name: match.name, passages });
      }
      const told = [...new Set(files.map((f) => f.tableId))];
      if (told.length) await tellTables(db, caller, await db.select(tableMark).from(tables).where(inArray(tables.id, told)));
      span.setAttribute("dispand.files.found", files.length);
      const wait = (await stillReading(db, job.workspaceId, scope)) ? WAIT : "";
      result = files.length ? "ok" : "none";
      const answer = files.length ? [asData(JSON.stringify(files)), wait].filter(Boolean).join("\n\n") : [NONE, wait].filter(Boolean).join(" ");
      return { ok: true, output: { found: files.length, answer } };
    } finally {
      span.setAttribute("dispand.result", result);
      counts.counter("dispand.files.searched").add(1, { "dispand.result": result });
    }
  });
}
