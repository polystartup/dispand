# The workspace archive

One archive holds a workspace's data, for its owner to load into an empty workspace of another Dispand install. Only the
format and its encrypted container exist so far (`packages/domain/src/archive/`): no export or import yet. It holds
tables, fields, rows and the files in cells.

It is a documented model, not a copy of the database: one record per thing a person recognises, named by ids local to the
archive. An import builds every database value from a parsed record and makes new ids; it never copies a column or an id
through.

## Layout

The format writes to and reads from named entries (`EntryWriter`, `EntryReader` in `entries.ts`), which the container
(below) implements. An entry's name is matched whole against those below, never used as a file path.

| Entry | What it holds |
| --- | --- |
| `README.txt` | What the archive is, for a person who opens it |
| `workspace/tables.jsonl`, `fields.jsonl`, `rows.jsonl`, `files.jsonl` | One JSON record per line |
| `files/<file id>` | A file's bytes |
| `manifest.json` | Written last: `format`, `writtenBy` (the build), `createdAt`, `workspace` (its name), `counts` of each kind, and `entries`: every other entry's `name`, `size` in bytes and `sha256` |

## Records

Ids are `t1`, `f3`, `r120` or `a7`: a table's, a field's, a row's or a file's.

```json
{"id":"t2","name":"Contacts","primitive":true,"parentFieldId":"f11","parentRequired":true}
{"id":"f8","tableId":"t1","name":"Status","type":"single-select","choices":[{"id":"c1","label":"Active"}],"position":7,"referencesTableId":null}
{"id":"r1","tableId":"t1","createdAt":"2026-01-02T03:04:05.123456Z","updatedAt":"2026-01-05T06:07:08Z","cells":{"f1":"Acme","f7":["a1"],"f8":"c1","f9":"r3"}}
{"id":"a1","name":"logo.png","mediaType":"image/png","size":8120,"entry":"files/a1"}
```

- **Table:** nested under another when `parentFieldId` names its reference field to that table; `parentRequired` says
  whether every row must name a parent row. Only a `primitive` table is nested. Two tables may have the same name, since a
  plugin's table may share one with a person's: an import settles it.
- **Field:** `choices` only for a single select, whose cells hold a choice's id; `referencesTableId` only for a reference.
  Fields of a table have different names, as the database compares them (`databaseLower`), and positions 0 to one
  less than their number; the one at 0 is the primary field.
- **Row:** `createdAt` and `updatedAt`, ISO times in UTC with up to six decimals, as the database keeps them: a row's page
  shows both, and a table's default order is the first. Rows made in the same microsecond go by id there, so an export
  writes a table's rows in that order, and an import makes their ids in the archive's. `cells` by field id. A reference holds a row's id, an attachment a list of file ids, any other cell its value as
  the product stores it (`data/fields.ts`). An empty cell is `null` or absent. A row too large for a line is several
  records, below.
- **File:** `mediaType` is the image type its first bytes gave, else `application/octet-stream`. The writer and the reader both refuse a file given as an image that doesn't start as one. Cells of one
  table only name it.

A row the product allows may pass the ceiling of a line many times over. It is then written in parts, one record each, one
after the other: every part repeats `id` and `tableId`, the first alone has the two times, every part but the last has `"more":true`, and each adds at least one cell,
so a row has at most as many parts as its table has fields. The largest cell, a long text of 100,000 characters each
escaped in six bytes, is 600,002 bytes, so a cell never needs two. `counts` counts records: each part is one.

```json
{"id":"r2","tableId":"t1","createdAt":"2026-01-02T03:04:05.123456Z","updatedAt":"2026-01-05T06:07:08Z","cells":{"f1":"Acme","f2":"A very long text…"},"more":true}
{"id":"r2","tableId":"t1","cells":{"f12":"Another…"}}
```

### What the database has besides

These columns have no place in a record, and an import fills them in:

| Column | Why |
| --- | --- |
| `workspace_id` of tables and attachments | The workspace it is loaded into |
| `owner_id` of tables, fields, rows and attachments | A person of the other install: the archive names no one |
| `plugin_id`, `plugin_component` and `definition` of tables, `plugin_field` of fields | The plugin isn't in the archive: its table becomes the workspace's own, as when a plugin is uninstalled and its table kept |
| `created_at` and `updated_at` of tables | No page shows them. `tables.list` gives when a table or its fields last changed: once loaded, that is the load |
| `created_at` of attachments | Never shown. The sweep of unused files counts from it, so a file loaded starts anew |
| `table_id` of attachments | The table whose cells name the file |
| `job_id` of attachments | Jobs aren't in the archive, and a file in a cell is its table's |
| `image` of attachments | Whether `mediaType` is an image's |

## Writing

`writeArchive` streams rows and files' bytes. It makes each record key by key, so nothing else an object carries is
written, and checks it with the reader's schemas. It splits a row only when its one record would pass the ceiling of a
line.

It stops at the first problem the reader would find, so an owner learns it while the workspace can still be changed.
The number of files is checked, and the tables and fields against each other, before any entry is added: an install on
PGlite tells apart names (`Ⓐ` and `ⓐ`) that every reader takes for the same. Each row is checked as it is written: its table, its files, and
its parent where its table requires one. Only two checks are left to the caller, as they would take every row's id:
that no two rows have the same one, and that the row a reference names is there.

## Reading

`readArchive` returns the model or its problems (keyed messages, `archive.*`, at most 100 and one saying there are more).
It trusts nothing in the archive. In order, each only once the one before found nothing:

1. The entries the container lists, the manifest and its format, then each listed entry's name, size and presence. An
   entry the manifest doesn't list is refused.
2. Each entry's bytes against its size and SHA-256, never reading past the size.
3. Each record against its schema, with the limits of the procedures that make those things by hand. A key or kind the
   format doesn't have is damage, and refused.
4. What records name: tables, fields, rows, files and entries. No id is used twice. The parts of a row are joined, and
   refused when one names another table, gives a cell again or adds none, when a time is missing from the first or on a later one, when they don't follow each other, or when the
   last is missing.

The ceilings (`format.ts`) are checked from the manifest, then again while reading:

| Ceiling | Value |
| --- | --- |
| Entries besides the manifest | 100,000: `README.txt`, the four of records, and up to 99,995 files |
| Tables | 10,000 |
| Fields, all tables together | 100,000 |
| Rows | 2,000,000 |
| Rows entry | 4 GiB |
| Tables and fields entries, each | 64 MiB |
| Files entry | 2 KiB for each of the 100,000 entries |
| A file | 10 MiB, as an upload |
| All entries together | 16 GiB |
| A line: one record | 1 MiB |
| Lists and objects in a line | 202: a row's own, its cells, and a list of files in each of 200 |
| The manifest | 32 MiB |
| Lists, objects and commas in the manifest | Four for each of the 100,000 entries, and 100 |

A line is parsed at once, so its ceiling bounds how long one parse holds the process. Its bytes don't bound the memory: 32 MiB
of nested brackets take about 900 MB once parsed, and as many of flat keys over 300 MB. So the lists and
objects are counted before each parse, and in the manifest the commas too, which bounds its keys and values. Those in
strings don't count.

## The encrypted container

`envelope.ts` holds the entries as one stream of bytes: a tar of them (`tar-stream`) inside an
[age](https://age-encryption.org/v1) file (`age-encryption`), which encrypts and authenticates every 64 KiB. An archive
never exists unencrypted outside memory. `sealArchive` gives the bytes as they are read; `openArchive` gives the entries of
such bytes. It is encrypted to one recipient, of two kinds:

- **A passphrase**, for a file its owner keeps (`<workspace>-<date>.dispand`). scrypt makes the key, at age's default work
  factor of 18 (256 MiB of memory, about a second). If the passphrase is lost, so is the file. It is read in Unicode's NFC
  form, so an accent typed on another system is the same.
- **An X25519 public key**, for a direct move: the receiving install makes a pair for that move alone (`moveKey`), keeps
  the identity and gives the sender the recipient. That the recipient really is the receiving install's is for whoever
  carries it to make sure.

**What waits on disk.** Both take a folder, `dir`, and keep files in it under numbers they make, each encrypted by age to a
key that only the process's memory holds, and deleted at the end. After a crash what remains can't be read, and is left to
be deleted.

- Writing: a tar entry starts with its size, known only once its stream ended, so each entry waits there until then. `dir`
  needs room for the largest entry. No byte is given meanwhile, so `sealArchive` takes an `AbortSignal`: aborted when the
  consumer goes away, it stops the reading of the entry, and what waited is deleted. A cancel waits for the database or
  file read in progress, so the export route must put a timeout on its reads, or pass them the same signal.
- Reading: a tar is read from its start, its manifest is last, and the format opens entries in any order and more than
  once. Going through the source again for each would decrypt all of it as many times as there are files. So it is
  decrypted once, and each entry kept. `dir` needs room for the whole archive, and is on a disk: in the reference
  deployment `/tmp` is in memory.

**What the reader refuses.** The source is hostile until age authenticated it, and what it holds after that too, since
anyone can encrypt to a public key or choose a passphrase. Each is a problem `readArchive` gives:

| Refused | Why |
| --- | --- |
| A wrong passphrase or key, a file cut short, a changed byte | Each says which it is. A changed byte in the last 64 KiB reads as a file cut short: they can't be told apart |
| A work factor over 18 | A crafted file would keep the server busy; the library alone would accept 20, four times the time and memory |
| A header over about 1 MiB, or for several recipients | The library holds the header whole, and tries each recipient |
| An entry that isn't a plain file: a link, a directory, a device | The format has none |
| An entry with an extended (pax) header | It could change the name or size; the writer never needs one. A global one alone changes nothing |
| A name the format doesn't write, after a long-name header is applied, or one used twice | A name is never a path |
| A size over the entry's ceiling, or the archive's in all | Refused from the entry's header, before its bytes are read |
| More than 256 KiB of tar outside the entries' headers and bytes | The library merges a global pax header into each later one without a pause: a few megabytes held the server for half a minute. The parser takes these bytes 4 KiB at a time, with a turn of the event loop between |
| An entry's size that isn't a whole number | The tar library gives one it can't read as `null`, and such an entry would never end. An extended or long-name header with a size it can't read, or below zero, isn't refused: it counts as empty, so the block after it is read as the next header |
| A tar that is broken, or an entry longer than its header says | What is over isn't a header |

## The format's version

`format` is the archive's own version, not the database's migration number. It goes up by one only when what a record
means changes, and then a step goes at the end of `UPGRADES` (`upgrades.ts`) that reads the previous format's records as
the new one's. An older archive goes through every step from its format on; a newer one is refused, with a message that
says to update the install.

It is still 1: no release has written an archive yet, so what a record means may change until one does.

## What it never holds

Passwords, keys, tokens, sessions and people's accounts; the ids of the database, of owners and of workspaces; who did
something. Of when, it holds only a row's two times and its own. Cells and files hold what people put in them, and are exported as they are.
