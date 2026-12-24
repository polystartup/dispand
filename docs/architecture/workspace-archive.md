# The workspace archive

One archive holds a workspace's data, for its owner to load into an empty workspace of another Dispand install. Only the
format and its encrypted container exist so far (`packages/domain/src/archive/`): no export or import yet. It holds the
workspace's data (tables, fields, rows and files) and its setup, secrets included, so that the workspace works after an
import as it did. **It holds secrets in plain text, and is only ever written inside the encrypted container** (below).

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
| `files/<file id>` | A file's bytes: one in a cell, in a skill or in a plugin |
| `workspace/<kind>.jsonl` | The setup, one entry per kind (below) |
| `secrets/secrets.jsonl` | The setup's secrets, each with the record it is of |
| `manifest.json` | Written last: `format`, `writtenBy` (the build), `createdAt`, `workspace` (its name), `counts` of each kind, and `entries`: every other entry's `name`, `size` in bytes and `sha256` |

## Records

Ids are `t1`, `f3`, `r120` or `a7`: a table's, a field's, a row's or a file's. The setup's have their own prefixes.

```json
{"id":"t2","ownerId":"p1","name":"Contacts","primitive":true,"parentFieldId":"f11","parentRequired":true}
{"id":"f8","ownerId":"p1","tableId":"t1","name":"Status","type":"single-select","choices":[{"id":"c1","label":"Active"}],"position":7,"referencesTableId":null}
{"id":"r1","tableId":"t1","ownerId":"p2","createdAt":"2026-01-02T03:04:05.123456Z","updatedAt":"2026-01-05T06:07:08Z","cells":{"f1":"Acme","f7":["a1"],"f8":"c1","f9":"r3"}}
{"id":"a1","ownerId":null,"name":"logo.png","mediaType":"image/png","size":8120,"entry":"files/a1"}
```

`ownerId` is whose each is: the id of one of the archive's `people` (below), or `null` once they are gone. A file's is who
uploaded it, `null` for one in a skill or a plugin.

- **Table:** nested under another when `parentFieldId` names its reference field to that table; `parentRequired` says
  whether every row must name a parent row. Only a `primitive` table is nested. A table is of one plugin at most
  (`plugins`, below), and has its name alone, as the database compares them (`databaseLower`), among the tables of that plugin,
  or of none: a plugin's may share one with a person's.
- **Field:** `choices` only for a single select, whose cells hold a choice's id; `referencesTableId` only for a reference.
  Fields of a table have different names, as the database compares them (`databaseLower`), and positions 0 to one
  less than their number; the one at 0 is the primary field.
- **Row:** `createdAt` and `updatedAt`, ISO times in UTC with up to six decimals, as the database keeps them: a row's page
  shows both, and a table's default order is the first. Rows made in the same microsecond go by id there, so an export
  writes a table's rows in that order, and an import makes their ids in the archive's. `cells` by field id. A reference
  holds a row's id, an attachment a list of file ids, any other cell its value as the product stores it
  (`data/fields.ts`). An empty cell is `null` or absent. A row too large for a line is several, as any record, below.
- **File:** `mediaType` is the image type its first bytes gave, else `application/octet-stream`. The writer and the reader both refuse a file given as an image that doesn't start as one. Cells of one
  table only name it.

A record may pass the ceiling of a line many times over. It is then written in parts (`parts.ts`), one line each, one after
the other: every part repeats the `id`, and a row's its `tableId`, while a row's first part alone has its owner and its two times; every
part but the last has `"more":true`; and each adds
at least one key or list item. A list goes on where the part before left it. When its last item is an object that has
`"more":true` too, the next part's first item goes on with that one. What a line has room for is never cut, so a cell is
always whole: the largest, a long text of 100,000 characters each escaped in six bytes, is 600,002 bytes. A text too large
for a line (an item's `content`, a page's `code`, a plugin entry's `manifest`) is a list of its pieces. `counts` counts lines: each part is one.

```json
{"id":"r2","tableId":"t1","ownerId":"p2","createdAt":"2026-01-02T03:04:05.123456Z","updatedAt":"2026-01-05T06:07:08Z","cells":{"f1":"Acme","f2":"A very long text…"},"more":true}
{"id":"r2","tableId":"t1","cells":{"f12":"Another…"}}
{"id":"w1","ownerId":"p1",…,"def":{"trigger":{…},"steps":[{"id":"add","type":"data",…,"inputs":[{"fieldId":"f1",…}],"more":true}]},"more":true}
{"id":"w1","def":{"steps":[{"inputs":[{"fieldId":"f2",…}]},{"id":"ask","type":"agent",…}],"edges":[…]},"schedule":null}
```

### What the database has besides

These columns have no place in a record, and an import fills them in:

| Column | Why |
| --- | --- |
| `workspace_id` of tables and attachments | The workspace it is loaded into |
| `plugin_id`, `plugin_component` and `definition` of tables, `plugin_field` of fields | They are in the plugin's own record (below) |
| `created_at` and `updated_at` of tables | No page shows them. `tables.list` gives when a table or its fields last changed: once loaded, that is the load |
| `created_at` of attachments | Never shown. The sweep of unused files counts from it, so a file loaded starts anew |
| `table_id` of attachments | The table whose cells name the file |
| `job_id` of attachments | Jobs aren't in the archive, and a file in a cell is its table's |
| `image` of attachments | Whether `mediaType` is an image's |

### The largest records

These kinds may pass it, each character counted at six bytes:

| Kind | Its largest record | What makes it large |
| --- | --- | --- |
| `rows` | 120 MB | 200 cells |
| `changes` | 248 MB | The cells before and after, and what waits on it |
| `items` | 1.96 MB | A webhook's body of 256 KiB, escaped twice |
| `pages` | 25 MB | 20 versions of 200,000 characters |
| `workflows` | 605 MB by its schema, 1.25 MiB by the request that saves it | 50 steps of 200 inputs |
| `plugins` | 64 MiB, its entry's ceiling | Its tables' definitions, its entry's manifest, or the agents it drafted |
| `tools` | 16 MiB, the answer that lists them | 200 actions, each with two schemas |
| `agents` | 6.1 MB | Two system prompts, and 800 rules |
| `triggers` | 1.4 MB | Two texts of instructions |
| `secrets` | 11 MB | The sign-ins to 20 issuers |
| `skills` | 1.6 MB | The paths of 500 files, twice |

Any other fits a line. They are split rather than moved to files: a file counts towards the
100,000 entries that a workspace's own files share, and what a page's code names is checked with its record.

## The setup

`setup.ts` holds the schemas. A key is `null` when the thing has none. Times are ISO 8601, UTC, as a row's: from year 1000 on.

| Kind | Ids | A record holds |
| --- | --- | --- |
| `people` | `p1` | Everyone in the workspace, and whoever else a record names: display name, e-mail address, role (`null` once they left) and profile, nothing else. Every other record names people by these ids (`ownerId`, `setById`…), so that a later install can give things back to whoever joins with that address |
| `invitations` | `in1` | One not accepted yet: address, role, who sent it and when it expires. Never its token, so its link is sent again |
| `runners` | `rn1` | A machine's name, so that what ran on one runner stays together once it is paired again |
| `harnesses` | `h1` | A CLI on a runner, or a provider's API, with its settings |
| `marketplaces` | `mk1` | Where it is read from. Its list of plugins is read again |
| `plugins` | `pl1` | See below |
| `tools` | `tl1` | Its address without secrets, or its runner's server; its actions as last listed, and which are off or may be polled |
| `skills` | `sk1` | A package: its files in effect, by file id, the tools it needs, and whether it came from the skill directory (`community`, as on its plugin), whose own list never travels. A plugin's has the plugin's own files too (`upstream`), so that its next update still merges what its owner changed. The built-in one has no files, as each install has its own |
| `agents` | `ag1` | Its settings, and what it may use. Stem has `builtIn: "assistant"` |
| `triggers` | `tr1` | What starts an agent, on or off, with its times |
| `items` | `it1` | An item a poll saw, or a webhook's delivery |
| `changes` | `ch1` | A change of a row that triggers still have to see |
| `workflows` | `w1` | Its current version, and its schedule's times |
| `pages` | `pg1` | A shared page: each approval's code and powers. The latest is the page |
| `memories` | `me1` | An entry of the workspace's memory, a table's or an agent's |
| `settings` | `st1` | The workspace's, at most one record |
| `budgets`, `prices` | `b1`, `pr1` | What a person set. What nobody set isn't there |
| `decisions` | `d1` | What an agent may do with a tool's action |
| `secrets` | `s1` | See below |

- **Plugins** travel as the smallest record they can be made from again. `git`: the repository and the commit it was
  installed at, and what its marketplace's entry says of it (`entry`: its skills' folders, and the parts of a manifest it
  carries, as the text of their JSON, up to the 5 MiB the product reads of a marketplace's file), as that is in the
  marketplace's repository, which may be another and changes; what it offers, its definitions and its own files are read
  from there. The files a manager approved for agents' sessions (`native`) have a commit of their own, as a Job's update
  moves the plugin without them, to another repository or folder too: `native` says where they are read again, its `url` and
  `root`, while the plugin is at that commit, and holds the files the product keeps (`files`) once it isn't, as nothing says
  any more where they were read. Either way an import takes them only if their content has the `digest` approved. `site` (a
  skill site, which serves only its latest version): with its files. `generated` (what an approved setup made): with the
  agents it drafted, as it has no package. An element of a plugin keeps the plugin's values and which of them its owner
  changed (`plugin`); a table's are in the plugin's record.
- **Triggers go on from where they were.** `enabled`, `nextFireAt`, `lastCheckedAt`, `pollCursor` and every item seen travel
  as they are, so an import turns on what was on, with no new baseline and no item twice. What was waiting is an item with
  the status `deferred`, or a change: `matched: false` when no trigger was matched with it yet, else `waitingTriggerIds`.
- **What was deleted but stays in the database** isn't in the setup: a workflow, kept for its runs (`archived_at`), which would
  run again, and a deleted trigger's budget, kept until its period ends (`ends_at`).
- **What is gone** is `null` or left out of its list, whichever keeps a thing from doing more than it did: a trigger's empty
  `fieldIds` watches no field, and `null` any.
- **A page's code** calls tables and fields by their ids. Each is written `{{dispand:t1}}` in it, and an import puts the new
  id there.
- **Secrets** are given already opened: the format opens and seals nothing. A record names whose it is, the `field`, and for
  a header its name and the `origin` it was sealed under, which must be the tool's. A model's address with a user name or a
  password must be the one its harness shows, without them, so that prompts and keys go nowhere else. A webhook's URL
  travels as its hash, all that is kept. No problem holds a secret's value.
- **A plugin's own address of its tool** (`upstream.url`) is a template where a parameter's name says it holds a secret, even
  if it holds none (`?design=compact`). The whole one is then a secret, `pluginUrl`: an import keeps that under the owner's, so
  that a reset gives it back and the plugin's next update finds no change it didn't make. When it has a setting's place in it
  (`${TOKEN}`) and shows as the tool's `url` does, it is the tool's stored address too: its owner left it alone.

```json
{"id":"tr5","ownerId":"p1","agentId":"ag1","enabled":true,"name":"New mail","config":{"kind":"poll","toolId":"tl1","action":"search",…},"nextFireAt":"2026-03-09T08:00:00.000Z",…}
{"id":"s3","toolId":"tl1","field":"header","name":"authorization","origin":"https://mcp.example.com","value":"Bearer …"}
```

`IDS` (`ids.ts`) is the one table of every place that holds an archive id, with the kind it names. A test walks every
schema and fails for a place missing from it.

## Writing

`writeArchive` streams rows, items, changes and files' bytes. It makes each record key by key, so nothing else an object
carries is written, and checks it with the reader's schemas. It splits a record only when it would pass
the ceiling of a line.

**What the product can store, the writer writes or repairs; it never refuses it.** An owner can't always change the value
that would stop their export: nobody edits a change that waits. Only an archive someone else made is refused, by the reader.
The writer still stops at the first problem the reader would find, since no archive that can't be read is worth writing: such
a problem is a mistake of its caller, or a workspace past a ceiling below. `product.test.ts` holds the rule: it makes a
workspace through the product's own procedures, drives it into each state that once broke it, and reads its archive back.

What is repaired (`REPAIRS` and `fitChange`):

- **What an edit of a table left behind.** Removing a choice, retyping or deleting a field converts the rows, but no change
  that waits for a trigger, nor what names the field. A change's cell is converted as its row's was, as far as its text says,
  else it is `null`; so is one naming a row that is gone, and a file that is gone leaves its list. A field that is gone is left
  out of a change, a trigger's `fieldIds` (the plugin's too) and a plugin's lists, and is `null` in a workflow's step. A poll's
  items hold only text.
- **A blank name.** A plugin's agent, a plugin or a marketplace whose files name it with spaces alone was stored so: they are
  written `Agent`, `Plugin pl1` and `Marketplace mk1`. Any other name is trimmed and refused empty where it is made.
- **What a server sent, past what a record may have.** A tool's `actions` of more than 16 MiB, or of more values than a
  record may have, are left out with `refreshedAt`: they are listed again.
- **What was stored before a limit.** A person's name is cut to 200 characters, or taken from their address when it is empty; a
  tool's `disabled` and `pollable` lose names twice in them, and past 200 the oldest its server no longer offers; an id a list
  holds twice is there once.
- **An address that holds a secret.** A tool's, and its plugin's own (`upstream`), are written as the product shows them
  (`splitSecretUrl`): the value of each parameter whose name says it is secret is that name. The caller gives the whole
  address as the tool's `url` secret, whether the product had sealed it or not; the writer adds the plugin's as `pluginUrl`. An
  address no tool can have (3,000 characters), which an update keeps under the owner's all the same, is left out: the tool
  couldn't be set back to it. Of the parts kept to mask it in answers, one
  that decodes to what no text may hold goes.
- **An entry's manifest** whose numbers are longer as the database gives them than in its file, and pass 5 MiB, is left out: the
  marketplace is read again anyway.
- **Names an install on PGlite tells apart** (`Ⓐ` and `ⓐ`) and every reader takes for the same: the second table, field or tool
  of such a name gets a number, `ⓐ (2)`.
- **What only looks like the archive's.** A mark in a page's code (`{{dispand:t9}}`) that names nothing is left as `dispand:t9`.

Before any entry is added, it checks:

- the number of files, whose entries must leave room for its own;
- the tables and fields against each other, and the tables against the plugins;
- the whole setup: each record, what it names (`IDS`, a change's cells, a page's code), what a workspace has only one of,
  which record has which secret, what the product takes, and the ceilings of its entries. A `SKILL.md` is read as its bytes
  are written.

So items and changes are read more than once, and the rows once more when a page or a change names one: these streams must
give their records again, and the same: each pass is counted and hashed, and one that differs from the first stops the
writer. So the caller reads the whole workspace inside one `REPEATABLE READ` transaction, where every query sees the same
data, a row deleted or an item added meanwhile included. Only the tables of the rows and files so named are kept. Each row
is checked as it is written: its table, its files, and its parent where its table requires one. Only two checks are left to
the caller, as they would take every row's id: that no two rows have the same one, and that the row a reference in another
row names is there.

## Reading

`readArchive` returns the model or its problems (keyed messages, `archive.*`, at most 100 and one saying there are more).
It trusts nothing in the archive. In order, each only once the one before found nothing:

1. The entries the container lists, the manifest and its format, then each listed entry's name, size and presence. An
   entry the manifest doesn't list is refused.
2. Each entry's bytes against its size and SHA-256, never reading past the size.
3. Each record against its schema. A key or kind the format doesn't have is damage, and refused.
4. What records name: tables, fields, rows, files and entries, then what the setup names (`IDS`), and what a workspace has
   only one of (`checks.ts`), such as a tool's name or a webhook's address. No id is used twice, and a list
   of ids or of files' paths (`DISTINCT`, `ids.ts`) holds each once. The parts of a record are joined, and refused
   when one names another table, gives a key or a cell again or adds nothing, when a row's owner or time is missing from
   the first or on a later one, when they don't follow each other, or when the last is missing.
5. Each record of the setup against the product (below), once what it names is known to be there; then what each `SKILL.md` says.

### What the product takes

An archive must load into a product whose pages and procedures work on it. So the format has no limits of its own on what a
person or an agent makes: `product.ts` gives each record back the form its procedure takes, and checks it with that procedure's
own schema, rules and counts, imported. `PRODUCT` has one function for each kind, and `COUNTS` what is counted across records:
a workspace's pages, the live entries of one memory, the headers of a tool, the deliveries that wait for a webhook. A test
fails for a kind without a check, and for a limit declared in the folders the setup is made in that no record is held to and
that doesn't say what else it bounds. The writer checks the same, so an archive it writes is one the reader takes.

What the product refuses at creation but may keep later isn't checked: a poll whose action its server dropped, an agent's effort
on a model that has none any more, a consult its agent's rights no longer allow, a key that no longer opens. Nor is what stops a
new page (an `onclick` attribute, which never runs).

The ceilings (`format.ts`) are checked from the manifest, then again while reading:

| Ceiling | Value |
| --- | --- |
| Entries besides the manifest | 100,000: `README.txt`, the 24 of records, and up to 99,975 files |
| Tables | 10,000 |
| Fields, all tables together | 100,000 |
| Rows | 2,000,000 |
| Rows, items, changes and pages entries, each | 4 GiB |
| Tables and fields entries, each | 32 MiB |
| Files entry | 2 KiB for each of the 100,000 entries |
| Values of the tables, fields and files, together | 3,000,000 |
| Items, and changes | 1,000,000 records each |
| Decisions | 500,000 |
| Any other kind of the setup | 100,000 records and 64 MiB |
| An item's content | 1.5 MiB and 2,000 bytes |
| A sign-in's client, tokens or discovery | 256 KiB each, as JSON |
| A file | 11 MiB, as much as a plugin's native files take; an upload has 10 |
| All entries together | 16 GiB |
| A line: one record, or a part of one | 1 MiB |
| Lists and objects in a line of tables, fields, rows or files | 202: a row's own, its cells, and a list of files in each of 200 |
| A record, its parts together | 41,048,576 characters of text, and 400,000 values |
| The manifest | 32 MiB |
| Lists, objects and commas in the manifest | Four for each of the 100,000 entries, and 100 |

Every size is in bytes; a limit in characters is one the product has on what a person types.

A line is parsed at once, so its ceiling bounds how long one parse holds the process. Its bytes don't bound the memory: 32 MiB
of nested brackets take about 900 MB once parsed, and as many of flat keys over 300 MB. So a line's values are counted before
each parse, and before a part is joined to those before it: its lists, objects, commas and keys, and in the
manifest all but the keys. Those in strings don't count, but the strings' characters do, each two bytes of memory
at most.

### Memory

**The reader holds no record of the setup.** It reads each kind twice, once for the ids and what other records are checked by
(`Known`: kinds, and digests of addresses), then to check it, and its model gives each as a stream read again from the archive.
What it holds is the tables, fields and files; an id and a table for each row, an id for any other record, and a hash for what
there is one of, all in typed arrays outside the heap (`numbers.ts`); and one record at a time.

So the largest archive taken fits beside the app in a container of 1 GB, where Node's heap is 562 MB. Measured, each in a
process of its own, at the most it held once garbage was collected:

| A valid archive with | Heap | Outside it |
| --- | --- | --- |
| Tools' schemas of 59 MiB, objects nested under keys of their own, and 172 MiB of prompts with one character past Latin-1 each | 50 MB | 2 MB |
| 50 pages of 20 versions of 200,000 Chinese characters (572 MiB), and 2,500 memories as full | 1 MB | 32 MB |
| Everything held at once: 99,000 files with names of 250 characters past Latin-1, 340,000 choices, 2,000,000 rows, 1,000,000 items, 500,000 changes, one of them 200 cells of 100,000 Chinese characters before and after, 99,000 harnesses and triggers, 70,000 tools, and two whose schemas nest 370,000 values | 274 MB | 156 MB |

The last was read in such a container beside 220 MB of other objects, at a peak of 919 MB in all. When the setup was held whole,
a valid one of 484 MiB took 1,786 MB of heap.

A key that no form of a kind has is refused at the part that has it, so nothing is kept of it.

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

It is still 1: no release has written an archive yet, so what a record means may change until one does. An archive with
neither the setup's entries nor their counts reads as a workspace with none.

## Where each table goes

`TABLES` (`tables.ts`) gives every table of the database its place, and a test fails for one it lacks:

- **Format (tables, rows, files):** `tables`, `fields`, `rows`, `attachments`.
- **Setup:** `user` (name, address, description; passwords never), `workspaces` (its name), `workspace_members` (roles), `workspace_invitations` (no token), `workspace_settings`, `harnesses`, `marketplaces`, `tools`, `plugins`, `plugin_files`, `plugin_native_files`, `skill_packages`, `skill_package_tools`, `skills`, `skill_files`, `skill_file_upstream`, `agents`, `agent_skills`, `agent_tools`, `agent_tables`, `agent_consults`, `agent_escalations`, `agent_native_plugins`, `agent_tool_decisions`, `triggers`, `schedules`, `poll_items`, `events` (those not yet matched or still waiting for a Job), `workflows` not deleted and their current `workflow_versions`, the workspace's `pages` and `page_versions`, shared `memories`, `spending_limits` but those of deleted triggers, `model_prices`, `runners` (name only).
- **History and private records (a later piece):** `events` already processed, deleted `workflows`, earlier `workflow_versions` and those of deleted workflows, `spending_limits` of deleted triggers, a person's own `pages`, `widgets` (on those pages only), `page_pins`, private `memories`, `memory_revisions`, `runs`, `step_runs`, `messages`, `message_parts`, `artifacts`, `artifact_consents`, `conversation_reads`, `chat_queue`, `cloud_sessions`, `questions`, `proposals`, `setup_steps`, `plugin_conflicts`, `roots`, `trigger_fires`, `schedule_fires`, `event_fires`, `polls`, `audit`, `spending`, `spending_calls`.
- **Follow their runner or person (a later piece that moves runners):** `subscription_enrollments`, `subscription_limits`,
  `personal_grants`.
- **Stay in the install:** `directory_skills` (a cache, read again by the next search: the community mark travels on each plugin and skill); `organizations`, `organization_members` (they belong to the install); `session`, `account`, `verification` (signed per install, and passwords never leave it); `oauth_client`, `oauth_resource`, `oauth_client_resource`, `oauth_refresh_token`, `oauth_access_token`, `oauth_consent`, `oauth_client_assertion`, `connector_grants` (connected AI apps connect again: tokens are bound to the old address and stored as hashes); `push_keys`, `push_subscriptions`, `push_deliveries` (bound to the old install's notification key); `runner_pair_requests`, `subscription_challenges`, `spending_reservations` (they last minutes, and die with their request or process).

## What it never holds

It does hold the workspace's secrets, in `secrets/secrets.jsonl` only, which is why it is only ever written inside an
encrypted container. It never holds:

- people's accounts, passwords and sessions, or anything of a person but their name, e-mail address, role and profile;
- the tokens of runners and Jobs, pairing codes and invitations' tokens, or a sign-in to a tool that is still under way;
- the ids of the database, of users and of workspaces. Cells, files and other texts hold what people put in them, and are
  exported as they are.

What the product doesn't keep, an archive can't hold:

- **A plugin's marketplace entry as it was at its install.** Only the last sync's is stored, so `entry` is today's: when the
  marketplace changed it since, reading the installed commit with it may give other parts of the plugin, or none. What was made
  from the plugin (its skills with their files, its tools, its agents) has its own record and doesn't depend on it. The next
  update reads both anew.
- **Where native files were read, once a Job's update moved their plugin.** They travel instead. One case can't be told: an
  update to the same commit at another folder. The files read there don't have the digest approved, so an import leaves the
  plugin without native files until a manager approves it again.

Not in it yet: what happened (conversations, Jobs and runs, deleted workflows, deleted triggers' budgets, the changes of
Jobs that a trigger on Jobs still has to see, a workflow's earlier versions, a memory's earlier revisions, polls, the Audit,
spending), and each person's private things (their own pages with their widgets, their pins, their private memory).
