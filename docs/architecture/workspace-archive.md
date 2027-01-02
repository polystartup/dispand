# The workspace archive

One archive holds a workspace's data, for its owner to load into a workspace of this Dispand install or another. The format
and its encrypted container are in `packages/domain/src/archive/`, the export in `packages/domain/src/exports/`. The import, in `packages/domain/src/imports/`, reviews a
file, then loads it whole or not at all. An archive holds the
workspace's data (tables, fields, rows and files), its setup, secrets included, its history with each person's own
things, and what its install ties to its people and its address, so that the workspace works after an import as it did, and a
person finds what they had. **It holds secrets in plain text, and is only ever written inside the encrypted container** (below).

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
| `files/<file id>` | A file's bytes: one in a cell, in a skill, in a plugin, or that a conversation or a tool brought |
| `workspace/texts.jsonl`, `texts/<text id>` | The texts too long for the record they are of (below), and each one's bytes, in UTF-8 |
| `workspace/<kind>.jsonl` | The setup, the history, then what is bound to the install, one entry per kind (below) |
| `secrets/secrets.jsonl` | The setup's secrets, each with the record it is of |
| `secrets/<kind>.jsonl` | The kinds bound to the install whose records hold a secret (`holdsSecrets`): no value of theirs is ever in a problem or a repair |
| `manifest.json` | Written last: `format`, `writtenBy` (the build), `createdAt`, `workspace` (its name), `address` (the public address of the install it comes from), `purpose` (`move`: the workspace is held where it was; `backup`: it kept working there, so what it holds may have gone on since), `counts` of each kind, the number of `choices` of all fields, and `entries`: the `name`, `size` in bytes and `sha256` of the README and of each entry of records. A file's and a long text's are in their records, so that the manifest is as small whatever the workspace holds |

## Records

Ids are `t1`, `f3`, `r120` or `a7`: a table's, a field's, a row's or a file's, of at most twelve digits. The setup's have their own prefixes.

```json
{"id":"t2","ownerId":"p1","name":"Contacts","primitive":true,"parentFieldId":"f11","parentRequired":true}
{"id":"f8","ownerId":"p1","tableId":"t1","name":"Status","type":"single-select","choices":[{"id":"c1","label":"Active"}],"position":7,"referencesTableId":null}
{"id":"r1","tableId":"t1","ownerId":"p2","createdAt":"2026-01-02T03:04:05.123456Z","updatedAt":"2026-01-05T06:07:08Z","cells":{"f1":"Acme","f7":["a1"],"f8":"c1","f9":"r3"}}
{"id":"a1","ownerId":null,"jobId":null,"name":"logo.png","mediaType":"image/png","size":8120,"sha256":"5f1c…","entry":"files/a1"}
```

`ownerId` is whose each is: the id of one of the archive's `people` (below), or `null` once they are gone. A file's is who
uploaded it, `null` for one in a skill or a plugin. Its `jobId` is the Job that a chat's message or a tool brought it to: until
a table's cells name it, only who may read that Job may open it.

- **Table:** nested under another when `parentFieldId` names its reference field to that table; `parentRequired` says
  whether every row must name a parent row. Only a `primitive` table is nested. A table is of one plugin at most
  (`pluginTables`, below), and has its name alone, as the database compares them (`databaseLower`), among the tables of that plugin,
  or of none: a plugin's may share one with a person's. `managersOnly`: only those who manage the workspace open it, where
  it goes as where it was.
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
for a line is a list of its pieces, joined once all are there. `counts` counts lines: each part is one.

`LONG` (`long.ts`) lists the places that may hold such a text, each with its limit: an item's `content`, a page's `code`, a
plugin entry's `manifest`, the address a plugin gives its tool, what a sign-in's servers sent, and most texts of the history. Where the place says so
(`manifest`, and every text or JSON of the history that the product keeps with no limit), one of more than 1,000,000 characters isn't in its record at all: it is an entry of its own, named by
`{"textId":"tx1"}` in its place, and is read a piece at a time. One text is of one place, and `texts.jsonl` has them in the
order the records name them: the reader goes through it once, and refuses one named out of that order. When a
record of the history has so many that it would pass its own ceiling, its shorter ones have entries too.

**JSON someone else defines is a text**: an action's schemas, a poll's `arguments`, an entry's `manifest`, a sign-in's documents, a call's arguments, a model's
turn (`raw`), a conflict's values.
The reader checks that it is JSON the database stores without parsing it (`json.ts`), so what it holds is its length, never
what its values would take.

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
| `plugin_id`, `plugin_component` and `definition` of tables, `plugin_field` of fields | They are in the plugin's tables' own records (`pluginTables`, below) |
| `created_at` and `updated_at` of tables | No page shows them. `tables.list` gives when a table or its fields last changed: once loaded, that is the load |
| `created_at` of attachments | Never shown. The sweep of unused files counts from it, so a file loaded starts anew |
| `table_id` of attachments | The table whose cells name the file |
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
| `plugins` | 60 MB | The 100 agents it drafted |
| `pluginTables` | 30 MB | A definition an update keeps, of 400 fields with 100 choices each |
| `tools` | 160 MB | 200 actions, each with two schemas of 64 KiB |
| `agents` | 6.1 MB | Two system prompts, and 800 rules |
| `triggers` | 2.6 MB | Two texts of instructions, and twenty conditions' values |
| `secrets` | 101 MB | An answer of 16 MiB of a sign-in's server |
| `skills` | 1.6 MB | The paths of 500 files, twice |
| `events` | 246 MB | A row's cells before and after |
| `people` | 7.2 MB | A picture |
| Any other of the history, or bound to the install, with a text or JSON | 246 MB, a record's ceiling | What it holds of a row, a step's outputs, a session's prompt: any over 1,000,000 characters is an entry of its own |

Any other fits a line. They are split rather than moved to files, as what a page's code names is checked with its record.

## The setup

`setup.ts` holds the schemas. A key is `null` when the thing has none. Times are ISO 8601, UTC, as a row's: from year 1000 on.

| Kind | Ids | A record holds |
| --- | --- | --- |
| `people` | `p1` | Everyone in the workspace, and whoever else a record names: display name, e-mail address, whether it was verified, role (`null` once they left) and role in the organization, profile, picture, language, whether they last worked here (`lastHere`), when they were deleted and whether by this organization (`archived`), the names of their access tokens to the workspace that have not ended (`tokens`: a token never travels, so each is named to make again), and their times. How they sign in is in `accounts`. Every other record names people by these ids (`ownerId`, `setById`…), so that a later install can give things back to whoever joins with that address |
| `invitations` | `in1` | One not accepted yet: address, role, who sent it and when it expires. Never its token, so its link is sent again, and whether a page made it (`fromPage`): its new link still enrolls no new account |
| `teams` | `tm1` | A team: its name, its description, which built-in team it is (`builtin`: `admins`, `managers` or `members`, one of each at most, else null), what it gives its people (`permissions`, each once, in order) and who is in it (`memberIds`): only people who can open the workspace, as the product reads them; Managers and Members have none, their people being the workspace role, and nobody is in Admins. Until teams can be given permissions, an archive's Managers hold every one and no other team holds any. An older archive has neither `builtin` nor `permissions`: every team holds nothing and no built-in team is made, as a workspace without one reads each person's rights from their role |
| `runners` | `rn1` | A machine: its name, who paired it, the last of its events handled (`lastSeq`), when it was paired and revoked. With the hash of its token among the secrets, it reconnects with the token it has; what its CLIs and servers are, it says again as it does |
| `harnesses` | `h1` | A CLI on a runner, or a provider's API, with its settings |
| `marketplaces` | `mk1` | Where it is read from. Its list of plugins is read again |
| `plugins` | `pl1` | See below |
| `pluginTables` | `pt1` | A table of a plugin's: its name there, the definition it was last merged with, and the plugin's names of its fields |
| `tools` | `tl1` | Its address without secrets, or its runner's server; its actions as last listed, and which are off or may be polled |
| `skills` | `sk1` | A package: who opens it (`access`: `workspace`, or `private` to its owner, never a plugin's or the built-in one), its files in effect, by file id, the tools it needs, and whether it came from the skill directory (`community`, as on its plugin), whose own list never travels. A plugin's has the plugin's own files too (`upstream`), so that its next update still merges what its owner changed. The built-in one has no files, as each install has its own |
| `agents` | `ag1` | Its settings, and what it may use. Stem has `builtIn: "assistant"` |
| `triggers` | `tr1` | What starts an agent, on or off, with its times, the conditions a row must meet and what each Job must leave behind (`doneWhen`, whose command, `passes`, is written but never restored: no manager of the workspace it is loaded into set it); since when it is on hold, by whom or by its own agent (`heldAt`, `heldById`, `heldByAgent`); what its event list filtered, by event (`webhookFiltered`); and a poll's or a webhook's fields agents may filter on (`filterFields`), checked at use |
| `items` | `it1` | An item a poll saw, or a webhook's delivery |
| `changes` | `ch1` | A change of a row that triggers still have to see |
| `takes` | `tk1` | A Take next trigger's last decision on a row of its table, at the row's version then: a row its Job did is not taken again, wherever the workspace goes on, until it changes. A decline names the Job it came from (`declinedJobId`); one not in the copy is a gone id, so the decline is shown to nobody |
| `workflows` | `w1` | Its current version, and its schedule's times |
| `pages` | `pg1` | A page an agent built: whose Job built it (`ownerId`), who opens it (`access`: `workspace`, or `private` to its owner), and each approval's code and powers. The latest is the page. An import keeps each approval for exactly that code and those powers, so a move feels like nothing happened, and never widens it: a power this install doesn't know, or a value its rules refuse (`Powers`), refuses the file |
| `grants` | `gr1` | Who may view, edit or manage a Custom item: the item by its kind and id (`item`), and one person, one team or everyone who can open the workspace (`subject`), with the level. An item not in the copy is a gone id, so the grant names nothing once loaded; one given to someone who hasn't accepted yet waits for them |
| `memories` | `me1` | An entry of the workspace's memory, a table's or an agent's |
| `settings` | `st1` | The workspace's, at most one record |
| `budgets`, `prices` | `b1`, `pr1` | What a person set. What nobody set isn't there |
| `decisions` | `d1` | What an agent may do with a tool's action, and the limits on its arguments, with why they ended where they did |
| `secrets` | `s1` | See below |

- **Plugins** travel as the smallest record they can be made from again. `git`: the repository and the commit it was
  installed at, and what its marketplace's entry says of it (`entry`: its skills' folders, and the parts of a manifest it
  carries, as the text of their JSON), as that is in the
  marketplace's repository, which may be another and changes; what it offers, its definitions and its own files are read
  from there. The files a manager approved for agents' sessions (`native`) have a commit of their own, as a Job's update
  moves the plugin without them, to another repository or folder too: `native` says where they are read again, its `url` and
  `root`, while the plugin is at that commit, and holds the files the product keeps (`files`) once it isn't, as nothing says
  any more where they were read. Either way an import takes them only as it reads them again from there, with the content of the `digest`
  approved: the file's own files and digests are its claims, so one it can't read, or whose `files` travel, loads with no native files, named in
  the finish list, until a manager approves them in Plugins. The digests
  of the two reads travel too (`contentDigest`, `scanDigest`), by which an install that scans plugins finds what it knows of
  them, what its manifest called its version (`version`), and who set it to update by itself (`autoUpdateById`); the newer version last found is looked for again. `site` (a
  skill site, which serves only its latest version): with its files, which its skills' package keeps (`skill_file_upstream`), or none where it was installed for none of its skills. `generated` (what an approved setup made): with the
  agents it drafted, as it has no package. An element of a plugin keeps the plugin's values and which of them its owner
  changed (`plugin`); a table's are in `pluginTables`. A definition is as the product keeps it, its parent waiting for a field or a
  table that the next update offers again included, and up to 400 fields: the new one's, and those of the old one still to be removed.
- **What an item or a change started and who made it** (`jobId`, and a change's `stepId` and `rootId`) are Jobs of the history.
- **Triggers go on from where they were.** `enabled`, `nextFireAt`, `lastCheckedAt`, `pollCursor` and every item seen travel
  as they are, so an import turns on what was on, with no new baseline and no item twice. What was waiting is an item with
  the status `deferred`, or a change: `matched: false` when no trigger was matched with it yet, else `waitingTriggerIds`.
- **What was deleted but stays in the database** is in the history, not the setup: a workflow, kept for its runs (`archived_at`),
  which would run again, and a deleted trigger's budget, kept until its period ends (`ends_at`).
- **What is gone** is `null` or left out of its list, whichever keeps a thing from doing more than it did: a trigger's empty
  `fieldIds` watches no field, and `null` any; a condition on a field that is gone is met by no row, as it was.
- **A page's code** calls tables and fields by their ids. Each is written `{{dispand:t1}}` in it, and an import puts the new
  id there.
- **A sign-in** is several secrets: what it is at (`oauth`), and each document its servers sent, a record each as long as the
  product takes an answer (`oauthClient` and `oauthTokens` of each issuer, `oauthDiscovery`).
- **Secrets** are given already opened: the format opens and seals nothing. A record names whose it is, the `field`, and for
  a header its name and the `origin` it was sealed under, which must be the tool's. A model's address with a user name or a
  password must be the one its harness shows, without them, so that prompts and keys go nowhere else. A webhook's URL and a
  runner's token (`runnerTokenHash`; none for one revoked or not paired yet) travel as their hashes, all that is kept. No problem
  holds a secret's value.
- **A plugin's own address of its tool** (`upstream.url`) is a template where a parameter's name says it holds a secret, even
  if it holds none (`?design=compact`). The whole one is then a secret, `pluginUrl`: an import keeps that under the owner's, so
  that a reset gives it back and the plugin's next update finds no change it didn't make. When it has a setting's place in it
  (`${TOKEN}`) and shows as the tool's `url` does, it is the tool's stored address too: its owner left it alone.

```json
{"id":"tr5","ownerId":"p1","agentId":"ag1","enabled":true,"name":"New mail","config":{"kind":"poll","toolId":"tl1","action":"search",…},"nextFireAt":"2026-03-09T08:00:00.000Z",…}
{"id":"s3","toolId":"tl1","field":"header","name":"authorization","origin":"https://mcp.example.com","value":"Bearer …"}
```

`IDS` (`ids.ts`) is the one table of every place that holds an archive id, with the kind it names, or the few it may. A test
walks every schema and fails for a place missing from it.

## The history, and each person's own things

`history.ts` holds the schemas. Every kind is a stream, its records in the order they were made: for messages, queued ones,
transcripts and setup steps, that is the only order there is.

| Kind | Ids | A record holds |
| --- | --- | --- |
| `jobs` | `j1` | A Job, a workflow's run or a conversation: its definition, the agent as it was, what made it and what it may do unasked, until when its person lets it go past their own plan's limit, whether a person tried its trigger (`trial`), what it must leave behind (`doneWhen`) and what was checked of it and what its agent says (`proof`, a checked row's version left out: a row's versions are its workspace's; a check command's output is content, and a check still running is imported as it was; its `doneWhen`'s command is written but never restored, so a Job still going runs none), the failed Job it runs again (`rerunOfId`), one at most for each, and, for one that runs a saved case, which (`caseId`) and what it was stopped at (`wouldHave`) |
| `cases` | `sc1` | A saved case: the input it copies of its Job, its title and note, who kept it, and when it goes with that Job's content. An import into an install that holds others counts that time anew, by the period there |
| `steps` | `sr1` | One node of it, with its session: harness, start, turn, queue, the connections its model rule waits on (`candidates`), what it waits to do, outputs and tokens |
| `messages` | `m1` | What was said, by whom, with files, a call's arguments and what it shows. Its text is whole: what was still streaming into it is its end |
| `artifacts` | `ar1` | A page or picture shown in a chat, with the people who let it run by itself (`runsForIds`) |
| `reads` | `rd1` | What a private conversation read of its person's other private things, which they are told before they share it |
| `limits` | `lm1` | An item a Job first used while it was restricted (`item`, as a grant names one): who may read the Job must have access to it. One not in the copy is a gone id, and still restricts it |
| `queued` | `q1` | A chat's message sent while it was busy |
| `sessions`, `transcript` | `cs1`, `ti1` | A session Dispand runs itself, as it stands, and each item of it as its model sees it |
| `questions` | `qu1` | A question, an Approval, a consult or a notice about spending or a plugin's scan: asked of whom, about what, answered how |
| `proposals`, `setupSteps`, `conflicts` | `pp1`, `ss1`, `cf1` | What an agent asked to change, with the notes of the setup it was made from (`setupNotes`, a manager's step's `notes`) and the hold each item was proposed over (`overHold`), what it asked its person to do, and a plugin's fields handed to Stem |
| `releaseNotes` | `rl1` | What Stem found in a newer version of a plugin, once per version: what of the workspace uses what changed in it, and the Job that read it. The fixes it drafted are `proposals` with `notes`, for whom owns what they change |
| `roots` | `ro1` | A root cause, its Jobs counted so far; stopped by a declined checkpoint, the Job it was asked on (`declinedJobId`), a gone id when that Job isn't in the copy |
| `fires`, `eventFires`, `polls` | `fi1`, `ef1`, `po1` | What a due time, an event or a poll did |
| `events` | `ev1` | A change of a row that no trigger waits for, a question's or a Job's, with the agent whose Job wrote it (`agentId`, absent in an older archive). One that a trigger waits for is in `changes` |
| `notes` | `no1` | What an agent told its Job's person without waiting for them, read or not. Once in an e-mail (`emailedAt`), never again |
| `audit` | `au1` | A row of the Audit |
| `spending`, `calls`, `endedBudgets` | `sp1`, `ca1`, `eb1` | What each budget spent in each period; each model call; a deleted trigger's budget, until its period ends |
| `toolEffects` | `te1` | Each call of a Job that may change something, its tool, action and person (one made with a person's private account stays theirs alone: with them away or gone, it is told to nobody, and the Question asked about it is held for them, nobody's until they accept), its Tool step and the Question asked about it, what came of it and who settled it (its agent, nobody, or a person): one still under way when it was written is `uncertain`, as no answer comes to it there, and one `uncertain` is loaded as declined by nobody, so nothing makes it again by itself and its agent can lift that once it has checked. Never its input, nor the key that matched a call again: on another install it matches none |
| `deletedWorkflows`, `versions` | `dw1`, `v1` | A deleted workflow; a version its runs started on, but the current one of a workflow that isn't deleted |
| `privateMemories`, `revisions` | `pm1`, `rv1` | A person's own memory with an agent; every memory's earlier versions, shared or private |
| `ownPages`, `widgets`, `pins` | `op1`, `wi1`, `pi1` | A page of widgets, with who opens it (`access`: `private` to its owner, or `workspace`), its widgets, and the pages in their sidebar. A `workspace` one whose owner was deleted has none (`ownerId: null`); a `private` one always has one |

```json
{"id":"j1","ownerId":"p2","source":"agent",…,"conversationId":"j1","sharedAt":null,"shareVersion":0,…}
{"id":"m1","jobId":"j1","stepId":"sr1","authorId":"p2","role":"user","text":"Look at {{dispand:t1}}","files":[{"fileId":"a3","name":"photo.png","image":true}],…}
{"id":"wi4","pageId":"op1","title":"Companies",…,"type":"table","tableId":"t1","fieldIds":["f1"],"sort":{"fieldId":"f1","dir":"desc"}}
{"id":"au4","ownerId":"p2","at":"2026-03-03T08:00:00.123456Z",…,"action":{"earlier":"job.retired"},…}
```

- **Private or shared is never a word of the archive's own.** Each record carries what the product reads to decide, so that an
  import applies the same rule:

  | What | Whose it is |
  | --- | --- |
  | `jobs` | Everyone's in the workspace while `conversationId` is `null`. Else as the Job it names says: its `ownerId`'s alone, and everyone's once its `sharedAt` is set (`readableRun`). One marked `managersOnly` is read only by those who manage the workspace, a conversation still its person's alone, and managers' once shared. A chat, an agent's or a workflow's, names itself, and a consulted Job the chat that asked. A chat that names none or another is refused, and any Job that names one that doesn't name itself. What says it is a chat is the definition the engine reads: an agent's Job always has its own (`def`), and a workflow's run never does, only its version's |
  | `steps`, `messages`, `artifacts`, `reads`, `limits`, `queued`, `questions`, `proposals`, `setupSteps`; `sessions` and `transcript` | As their Job's. A record of one Job that names a step of another is refused, and what the product finds by its id alone (below) |
  | `questions` | Also in the Inbox of `addresseeId`, whoever passed it there or took it over (`route.byId`) |
  | `notes` | `addresseeId`'s |
  | `files` | As the Job of its `jobId`'s, until a table takes it |
  | `privateMemories` | `personId`'s alone; their `revisions` too. `memories` are everyone's |
  | `cases` | Everyone's. One of a Job in a conversation is refused |
  | `ownPages`, their `widgets`; `pins` | A `private` one's `ownerId`'s; `personId`'s. A `workspace` one and `pages` are everyone's, whoever loads it theirs until their owner accepts; one `private` of `pages` its owner's once they accept |
  | `audit` | As the product's Audit page shows them, by `ownerId`, `action`, `details` and the Jobs a row names |

  A person is an id of `people`, refused when it isn't there. `null` is someone since purged: a conversation of theirs that wasn't
  shared is nobody's to read.
- **What the product finds by its id alone is of one Job**, whoever names it, or what is said in one person's chat would go on in another's.
  Refused are:
  - a session named by a step, as its own or as the one it waits to end, that another step has, and a question that names the session of another step:
    a runner's session too, which has no record;
  - the folder of a step's session on its runner (`start.runKey`) that another step has: the runner goes on with the CLI's session it kept there;
  - a message a step's turn took, a queued one became, or a session was given, and a proposal or its question, of another Job;
  - a file of another Job, or of none, in what a chat gives its model: `files` of `messages`, `queued`, `transcript` and what a session has yet to read;
  - a question that waits for a consulted Job, unless that Job names it back and is in the same conversation.

  An artifact, and a Job that is only shown, are read with their reader's own rights. A checkpoint's root is of many Jobs, and one
  that is opened again leaves it for a new one: which root its question names is not held to its Job's.
- **What is gone keeps an id of its own**, `x1`, where the product still names it: a deleted agent that spent, a row an event
  changed, a runner's session, a personal subscription's enrollment since ended. It names no record, and says only that two
  places name the same thing. A place where the database itself clears the name is `null`.
- **A text names a thing by its mark**, as a page's code does: an import puts the new id there, so that a session goes on with ids that
  are. JSON that an agent, a tool or a model made is the text of it. A cell that an event keeps is a value, as in a row. What a provider signed (`raw`: a model's reasoning) and the
  name of a session's folder on its runner (`runKey`) are exported as they are: changed, neither would be taken. Nothing in `raw` is a mark, for the writer or the reader.
- **What only the old install can compute** is said, not copied: `current`, whether a permission was given for the tool as it is
  here; `marked`, for the address and account it has here; `current` of a poll's Job, whether its trigger still makes the call that read its item, which
  running it again asks; `agentChanged`, whether an agent changed since its person last wrote.
- **A Job goes on from where it was**: its root's count, its queue, the question it waits on, the call that was running, which is never
  run again. A CLI's session has no record, as it is on its runner. The Job's token, its trace and the connection its start went on don't travel.
- **An action of the Audit this version doesn't know** stays, as `{"earlier": <its name>}`. A row is never refused for its action.
- **What a deferred trigger waits for** is told once: by `changes` for a row's change, by `items` for a poll's or a webhook's, and by
  `eventFires` for a Job's.

## What is bound to the install

`install.ts` holds the schemas. They are what an install ties to its people and its own address: with them, on an install that holds
only this workspace, people sign in as before, runners reconnect, and connected apps and notifications go on. Which of them an
import writes depends on what the receiving install already holds, and isn't said here. Every kind is a stream, as the history's.

| Kind | Ids | A record holds |
| --- | --- | --- |
| `accounts` ° | `ac1` | A way a person signs in: the hash of their password, or a provider's account, without the tokens it gave (nothing reads them, and the next sign-in there gets new ones). `accountId` is `null` where the product keeps the person's own id there. None of someone else who also belongs to another organization of the install, and, where several organizations share the install, none but the owner's who exports it: a shared install's copy carries only its owner's own sign-ins. The others' aren't this organization's to hand over, so they go as anyone without one, never read, and the load invites them with their role (the owner who exports keeps theirs). Nothing says why, and the check counts them alone (`signingUpAgain`, `scope.ts`) |
| `organizations` | `or1` | At most one: its name, its limit on files (`null` for none) and the three retention periods. Who is in it is with each person |
| `enrollments` | `en1` | A person's own subscription on a runner's CLI, with its plan's limits as last reported. `enrolledAs` is its id in the install it comes from: the runner keeps the sign-in by it and refuses any other, so an import keeps it beside the new one |
| `personalGrants` | `ps1` | What lets a step spend one, for minutes |
| `planCaps` | `pc1` | The limits a person set on their own subscriptions of one CLI, by window. Those a manager set on a runner's own login are its runner's |
| `clients` ° | `cl1` | An AI app, by its `identifier` (its `client_id`), as its own document describes it. Its keys (`jwks`) are the text the product stores, not checked as JSON |
| `resources`, `clientResources` | `rs1`, `cr1` | What tokens are for: the install's `/mcp`, by its whole address; and which app may ask for it |
| `connections` | `cg1` | A person's connection of an app to the workspace, ended or not: `connector_grants` |
| `refreshTokens` °, `accessTokens` ° | `rt1`, `at1` | A token by its hash, the connection it acts for (`connectionId`) and the addresses it is for (`resources`) |
| `consents` | `cn1` | What a person allowed an app |
| `assertions` | `as1` | None: an app's signed proof already used lives minutes and stays in the install. An older file's are read and dropped |
| `pushKeys` ° | `pk1` | At most one, and none from an install shared by several organizations (below): the key pair every browser subscribed with, the private one opened |
| `pushSubscriptions` ° | `pb1` | A browser a person gets notifications in, its keys opened |
| `pushDeliveries` | `pd1` | A question, a Job that failed or a note a browser was told of (`aboutId`), so that it isn't again |
| `notificationSettings` | `ns1` | What a person hears about and how, since when by e-mail, and the hour and zone of their morning summary. One who changed nothing has none |
| `summaries` | `ms1` | A person's last morning summary of the workspace: the day it was taken and the period it told of, so that the next neither repeats nor skips |
| `emailSends`, `emailDeliveries` | `es1`, `ed1` | When a person was last mailed about the workspace; a question or a Job that failed they were mailed, so that they aren't again |

° In the `secrets/` folder.

- **The address.** The manifest's `address` is the install's `BETTER_AUTH_URL`, as it is set there. The product makes of it the address
  tokens name (`new URL("/mcp", address)`), so two installs have the same when that is equal: then the apps' tokens work as they
  are. The addresses in `resources` and in tokens are kept whole, as an install whose address changed may have older ones.
- **The history names them** by their ids: a step's and a call's `enrollmentId`, a question's `grantId`, a conversation's connection,
  and the Audit's. One that is over and deleted is gone (`x1`), as any other.
- **The notification keys belong to an install that holds one organization.** Every person of an install uses its one pair. So an install
  shared by several organizations puts none in an archive. An import takes the archive's pair only where the install holds no other workspace and answers at the
  archive's address (`adoptsPushKeys`, `push/keys.ts`): anywhere else it would replace the key of everyone who is there, or be of no use to browsers that
  subscribed at another address. Which it is belongs to the install, never to a request or a file:
  `Tenancy.severalOrganizations`, given to `openDb`, one organization by default. A file without a pair is a valid one: `readArchive` then lists, for
  each browser it holds (`repairs`, a stream), that its person must turn notifications on again.
- **Only this workspace's.** An install may hold others: an export gives the connections of this one, with the tokens, consents and apps they
  name, and the deliveries of its questions. A person's browsers and accounts are theirs whichever workspace they open.
- **A browser's session stays.** `inSession` says that a token was issued in one: an access token dies with it, so an import leaves it
  out and the app asks for another with its refresh token, which outlives it.
- **Left out:** the answer kept for a refresh token presented twice in a minute (`rotation_replay_response`), sealed under the install's own
  key and of no use after that minute; `reference_id` of an app, which the product never sets; and the bytes the organization's files take, counted again as they are loaded.

```json
{"id":"cg1","personId":"p1","clientId":"cl1","label":"Claude","createdAt":"2026-03-03T08:00:00.000Z","endedAt":null,"endReason":null}
{"id":"en1","enrolledAs":"enr_…","runnerId":"rn1","personId":"p1","harness":"codex","identity":"sha256:5f1c…","signInNeeded":false,"createdAt":"2026-03-02T08:00:00.000Z","limits":null}
```

## Writing

`writeArchive` streams rows, items, changes, the history, what is bound to the install and files' bytes. It makes each record key by key, so nothing else an object
carries is written, and checks it with the reader's schemas. It splits a record only when it would pass
the ceiling of a line.

**What the product stores, the archive carries.** An owner can't always change the value that would stop their export: nobody
edits a change that waits. So what the product stores and runs with is written as it is, and the reader takes it: a plugin's table
whose parent waits, a name of spaces alone or of more than a person may type now, a tool's `disabled` and `pollable` with
names twice or more than a server may offer, an address a plugin gives that no tool could have, a tool's actions and an entry's
manifest however many values they hold. Only an archive someone else made is refused, by the reader.

**What no install could run with is repaired, and every repair is said.** The writer compares each record with what it was
given and lists every difference (`repairs.ts`), so whatever changes a value, none goes unsaid. `planArchive` reads and checks the whole
workspace before anything is written, and gives the list, for an export to show its owner before they confirm it; `writeArchive`
gives it too. Each `Repair` has the record's `kind`, `id` in the archive and `name`, where in it (`at`), whether that was `changed` or
`removed`, what is there `now`, and a sentence (`say`). It never holds what was there, nor a secret.

```json
{"kind":"changes","id":"ch1","name":"Deals","at":"after.f2","change":"removed","now":null,"say":{"key":"archive.repair.removed","values":{"item":"Deals","at":"after.f2"}}}
{"kind":"fields","id":"f9","name":"ⓐ","at":"name","change":"changed","now":"ⓐ (2)","say":{"key":"archive.repair.now","values":{"item":"ⓐ","at":"name","now":"ⓐ (2)"}}}
```

What is repaired (`REPAIRS`, `fitChange` and `tellApart`):

- **What an edit of a table left behind.** Removing a choice, retyping or deleting a field converts the rows, but no change
  that waits for a trigger, nor what names the field. A change's cell is converted as its row's was, as far as its text says,
  else it is `null`; so is one naming a row that is gone, and a file that is gone leaves its list. A field that is gone is left
  out of a change, a trigger's `fieldIds` (the plugin's too) and a plugin's lists, and is `null` in a workflow's step and in a trigger's conditions. A poll's
  items hold only text.
- **An id a list holds twice** is there once, as an import keeps each in a table of its own.
- **What no text of a database holds.** Of the parts of an address kept to mask it in answers, one that decodes to that goes.
- **Names an install on PGlite tells apart** (`Ⓐ` and `ⓐ`) and every reader takes for the same: the second table, field or tool
  of such a name gets a number, `ⓐ (2)`.
- **What only looks like the archive's.** A mark in a page's code or a text of the history (`{{dispand:t9}}`) that names nothing is
  left as `dispand:t9`, the braces of another around it taken with its own. No mark names a long text (`tx1`), which is its record's alone.
- **A widget** loses the fields that are gone from its columns, its cover and its order; a Number's or a Chart's is `null` in its filters, its figure and its groups.
- **An Audit row's details** lose what this version has no place for.
- **A Job's agent as it was** loses the bundles this version doesn't have (`inbox`), which give the Job nothing.

Nothing is ever cut: a step's output, a tool's answer, a model's turn, a conflict's value and a session's last event travel whole,
whatever their length.

An address that holds a secret isn't repaired but said otherwise: a tool's, and its plugin's own (`upstream`), are written as the
product shows them (`splitSecretUrl`), the value of each parameter whose name says it is secret being that name. The caller gives the
whole address as the tool's `url` secret, whether the product had sealed it or not; the writer adds the plugin's as `pluginUrl`.

`product.test.ts` holds both rules. It makes a workspace through the product's own procedures, drives it into each state that
once broke an export, and reads its archive back. For every check of `product.ts` it then drives the product towards the state that
check refuses, to see it refused there too, or says why the product never stores it: a check without either fails the test.

Before any entry is added, it checks everything the reader will, so that what can't be written is said by its record and its place in
it, never halfway:

- how much of the reader's room the records would take;
- the tables and fields against each other, and the tables against the plugins;
- the rows: their tables, cells, files, parents, and the rows they name;
- the whole setup: each record, what it names (`IDS`, a change's cells, a page's code), what a workspace has only one of,
  which record has which secret, and what the product takes; and each `SKILL.md`.

Only a file whose bytes aren't those the workspace says stops it later. The history is checked as the setup is, a record at a time, each
long text of it included. So the streams are read more than once, and must
give their records again, and the same: each pass is counted and hashed, and one that differs from the first stops the
writer. So the caller reads the whole workspace inside one `REPEATABLE READ` transaction, where every query sees the same
data, a row deleted or an item added meanwhile included. An `AbortSignal` stops the check at the next record. The writer holds the
tables, the fields, the files' records and the setup but its items and changes, as its caller gives them, and the ids of the rest.

## Reading

`readArchive` returns the model, with what the archive doesn't have that a person must do again (`repairs`), or its problems (keyed messages, `archive.*`, at most 100 and one saying there are more).
An archive of an older format is read as the current one, one step per format (`upgrades.ts`), before its records are checked.
Format 2: a GitHub tool's file writes (`create_or_update_file`, `push_files`, `delete_file`) and its server's
`merge_pull_request` start off; a format-1 tool comes with them off, as one installed now.
Format 3: a plugin's native pin names the manifest files its review read (`native.manifests`, `PLUGIN_MANIFESTS` when
written; a format-2 pin names format 2's list). On loading, a pin whose native files hold a listed manifest it doesn't
name is approved again by a manager.
Format 4: a page has `ownerId` and `access`. A format-3 `pages` record comes with no owner and `workspace`, and an `ownPages` one `private`, as they were.
Format 7: a workflow has `access`. A format-6 `workflows` record comes with `workspace`, as every workflow was.
Format 8: a skill has `access`. A format-7 `skills` record comes `workspace`, as it was.

It trusts nothing in the archive. In order, each only once the one before found nothing:

1. The entries the container lists, the manifest and its format, what the reader would hold of as many records, then each listed
   entry's name, size and presence. An entry the manifest doesn't list is refused, and a file or a long text no record has.
2. Each entry's bytes against its size and SHA-256, never reading past the size: those of records, then the files' and the long texts'.
3. Each record against its schema. A key or kind the format doesn't have is damage, and refused.

4. What records name: tables, fields, rows, files and entries, then what the setup and the history name (`IDS`, and the marks
   in a text), and what a workspace has only one of (`checks.ts`), such as a tool's name or a webhook's address. No id is used twice, and a list
   of ids or of files' paths (`DISTINCT`, `ids.ts`) holds each once. The parts of a record are joined, and refused
   when one names another table, gives a key or a cell again or adds nothing, when a row's owner or time is missing from
   the first or on a later one, when they don't follow each other, or when the last is missing.
5. Each record of the setup and the history against the product (below), once what it names is known to be there; then what each
   `SKILL.md` says.

### What the product takes

An archive must load into a product whose pages and procedures work on it. So the format has no limits of its own on what a
person or an agent makes: `product.ts` gives each record back the form its procedure takes, and checks it with that procedure's
own schema, rules and counts, imported. `PRODUCT` has the checks of each kind by name, and `COUNTS` what is counted across records:
a workspace's pages and each person's own, the live entries of one memory, the headers of a tool, the deliveries that wait for a
webhook, the steps a conversation asks of its person. A test fails for a kind without a check, and for a limit declared in the
folders the setup and the history are made in that no record is held to and that doesn't say what else it bounds. The writer checks the same, so an archive it writes is one the reader takes.

Of the history, what a person or an agent gives is checked so: deleted workflows and versions, a Job's agent, time zone and
remembered rules, a step's chosen model and what it waits to do, artifacts, queued messages, what a session asks and the answers,
proposals, setup steps, ended budgets, memories and their revisions, own pages and widgets. Nothing validates what the engine
alone writes, so its records are held to their own schemas (`engineWritten` in `product.ts`): roots, messages, reads, transcripts,
spending, calls, conflicts, fires, events and what each did, polls and the Audit. What retention emptied is taken empty.

Of what is bound to the install: the organization's name and periods, a subscription's limits as a runner may report them, an app's address as
the connect page takes it, a browser's subscription, and that the notification keys are a pair. The rest is made by the
sign-in's library and its OAuth provider, and held to its schema: a token is a hash or nothing, never one in clear.

What the product refuses at creation but may keep later isn't checked: a poll whose action its server dropped, an agent's effort
on a model that has none any more, a consult its agent's rights no longer allow, a key that no longer opens. Nor is what stops a
new page (an `onclick` attribute, which never runs). A plugin's files are held to what keeps them: a skill site's to a package for each
of its skills, native ones to the 11 MiB a session mounts.

A check that a hostile value sends too deep is a problem, never an error: JSON is read to a depth of 10,000, and what a schema of
the product's can't follow is refused as a value it doesn't take.

### The ceilings

**A ceiling bounds what is in memory at once, never how large a workspace is.** Entries, files' bytes and the archive have no size of their
own, and no kind has a number of records: what the reader keeps of them all is one sum with one ceiling. Beside each, what the product allows:

| Ceiling (`format.ts`) | Value | The product's own |
| --- | --- | --- |
| What the reader holds of all records (`heldBytes`) | 128 MiB: 16 million rows, or 1.7 million files, or as many of each as fit | None |
| A record's characters, with what each of its parts repeats, a text in pieces counted twice | 41,048,576 | 40,000,000: a change of a row of 200 cells of 100,000, before and after |
| A record's values: its lists, objects, commas and keys | 210,000 | 204,000: a plugin's table of 200 fields, beside the 200 of its update, with 100 choices each |
| A line: one record, or a part of one | 1 MiB | None: a longer record is several |
| Lists and objects in a line of tables, fields, rows or files | 202 | 202: a row's own, its cells, and a list of files in each |
| A text kept in its record, where it may have an entry of its own | 1,000,000 characters | None: a longer one is streamed |
| A plugin entry's `manifest` | 31,457,280 characters | 5 MiB of a file, whose numbers may be written longer |
| A document of a sign-in | 16,777,216 characters | 16 MiB for an answer |
| A plugin's address | 1,048,576 characters; 18,874,368 as the product shows it | 1 MiB for a plugin's file of servers, and for one its marketplace declares |
| An item's content | 1.5 MiB and 2,000 bytes | 256 KiB, escaped twice |
| An action's schema; a poll's `arguments` | 65,536; 16,384 characters | The same |
| A file | 11 MiB | 11 MiB for a plugin's native files together, 10 for an upload |
| Values in a `SKILL.md`'s frontmatter | 50,000 of the marks that part them | None but the file's 2 MiB: a million of them take 1 GB as YAML |
| A list the product sets no limit to | 100,000 items | None |
| A person's picture | 1,000,000 characters in its record, an entry of its own past that | None |
| A text of an app's document, an address or a scope a token names | 6,144 characters | 5 KiB for the whole document |
| An app's address (`identifier`) | 512 characters | The same (`MAX_FIELD`) |
| A browser's address; each of its keys | 2,048; 256 characters | The same |
| A subscription's windows | 10 | The same (`MAX_PLAN_WINDOWS`) |
| The install's address | 2,000 characters | None |
| The manifest | 64 KiB | |

Every size is in bytes; a limit in characters is one the product has on what a person types. A text past its limit is refused
as its pieces come, before they are joined.

A line is parsed at once, so its ceiling bounds how long one parse holds the process. Its bytes don't bound the memory: an object
under a key of its own takes eight bytes of text and 176 of memory. So a line's values are counted before
each parse, and before a part is joined to those before it: its lists, objects, commas and keys. Those in strings don't count, but
the strings' characters do, each two bytes of memory at most.

### Memory

**The reader holds no record.** Those of the history name each other in any order. It reads every kind for its ids, then to check it, and its model gives each as a stream read again
from the archive. What it holds is a sum of the ceilings, whatever the archive:

| What | At most |
| --- | --- |
| Of all records together, in typed arrays outside the heap (`numbers.ts`, `held.ts`, `known.ts`): 8 bytes for each id, sorted; at the place of its id, what others are checked by; and while a kind is checked, 15 for each thing there is one of, or that is counted, dropped after it | 128 MiB (`MAX_HELD_BYTES`) |
| The texts of the largest record, two bytes a character | 78.3 MiB (2 × `MAX_RECORD_CHARACTERS`) |
| Its values, 90 bytes each, as they were parsed and as the schema gives them | 36.0 MiB (2 × 90 × `MAX_RECORD_VALUES`) |
| An address of a plugin's, parsed to tell its secrets: 32 bytes for each of its 1,048,576 characters. One longer is never parsed: it is ASCII, and what the whole one shows | 32 MiB |
| A line, a `SKILL.md`, a file's piece, and what a check makes and drops | 16 MiB |
| **In all (`MOST_HELD`)** | **290.3 MiB** |
| What a passphrase takes to open the container (`envelope.ts`), outside the heap, before the first record is read | 256 MiB |
| **An import in all (`MOST_HELD_OPENING`)** | **546.3 MiB** |

`heldBytes` (`checks.ts`) computes the first from the manifest's counts, before any record is read: a table takes 19 bytes, a
field 17, a choice 15, a file 77, a tool 44, a step 57, a workflow or a version of one 38, a question 16, a Job, a session, a message or a proposal 12, a trigger 10, any other 8, those bound to the install included, and for each record of the one kind being checked, 15 more for each thing there is one of or that is counted, 60 at most.
The writer computes it too, and refuses such a workspace before it writes anything. Two records are never held at once: every loop
over them drops one before the next is read (`each`).

In a container of 1 GB, Node's heap is 536 MB, of which the app uses 220. Were all of the sum in it, it would leave the app 231 MB; almost half of it is outside.
With the app at rest the process has 320 MB of the container's 1,074, and an import in all takes 573 at most.

Measured, each in a process of its own, at the most held once garbage was collected:

| A valid archive, or one refused | Heap | Outside it | Both, of 290.3 MiB |
| --- | --- | --- | --- |
| Two changes and two events of 398 cells of 100,000 Chinese characters each, a message of 1,000,000 and a model's turn of 30,000,000, and little else | 78 MiB | 0 | 78 MiB |
| A sign-in's document of 38,000,000 Chinese characters, refused at the piece that passes its limit, beside two such changes | 76 MiB | 0 | 76 MiB |
| The setup alone, 1.1 GiB: 1,890,473 records and 3,960,100 choices, names of 80 Chinese characters, and two such changes | 77 MiB | 87 MiB | 164 MiB |
| **The room full, of the setup and the history**, 3.5 GiB: 3,965,383 records, 800,005 of them steps, and 2,965,100 choices, such names, and the large records of the first | 74 MiB | 105 MiB | **180 MiB** |
| The same, in a container of 1 GB with the heap Node gives itself there, beside 220 MB of other objects | 75 MiB | 105 MiB | **181 MiB** |

Read without these collections, the last took 6 minutes, and the process 871 MB at its peak, 736 in another run. Both of
the room full were measured when a step took 15 bytes less, which only moves how many records fill it.

An import read with a passphrase in a container of 1 GB, beside 220 MB the app has in Node's heap, garbage included: 84,000
fields of 100 choices, which nearly fill the room, and two of the largest changes. The heap went up to 368 MB, the arrays
outside it to 292 as the passphrase was checked, and the whole process to 794 MB of the container's 1,074.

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
  needs room for the largest entry. Whenever nothing else goes out for ten seconds, an entry named `waiting` does: 65,024 zeros, which the
  reader drops, counted in its `room`. So neither a check nor a large entry is long enough a silence for a proxy to end the
  download. A consumer that went away isn't noticed by it, so `sealArchive` takes an `AbortSignal`: aborted when the
  consumer goes away, it stops the reading of the entry, and what waited is deleted. A cancel waits for the database or
  file read in progress, so the export ends one its reader left (below).
- Reading: the caller says how many bytes of the disk an archive may take (`room`), as the format has no size of its own: past
  it, the archive is refused. What waits there is as large as the archive, never larger. A tar is read from its start, its manifest is last, and the format opens entries in any order and more than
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
| A file's size over its ceiling, or the archive's over the `room` its caller gives it | Refused from the entry's header, before its bytes are read |
| More than 256 KiB of tar outside the entries' headers and bytes | The library merges a global pax header into each later one without a pause: a few megabytes held the server for half a minute. The parser takes these bytes 4 KiB at a time, with a turn of the event loop between |
| An entry's size that isn't a whole number | The tar library gives one it can't read as `null`, and such an entry would never end. An extended or long-name header with a size it can't read, or below zero, isn't refused: it counts as empty, so the block after it is read as the next header |
| A tar that is broken, or an entry longer than its header says | What is over isn't a header |

## The export

`organization.exportPlan`, `organization.confirm` and the route `POST /exports` (`apps/web/src/server/exports.ts`), which calls
`startExport`: a procedure like any other, on no router, as the API gives no stream of bytes. All are the organization's owner's.

- **Confirmed again.** `requireConfirmed` (`exports/confirm.ts`) is asked by `startExport` and by `organization.releaseWorkspace`. Better
  Auth checks the password (`verifyPassword`) and keeps the confirmation in its `verification` table for five minutes, for the
  session that made it. Someone with no password is confirmed by a session made in the last five minutes. Five tries a minute, counted by person.
- **Checked first.** The plan gives what the writer would change (`Repair`, the first 1,000 of them, and how many more), without its new value, and without the item's name for what
  may be private: the history, and what is bound to the install. It takes minutes for a large workspace, so its answer is a stream of
  one item, which the heartbeat of every stream keeps open. The download's own check (`planArchive`) runs once its response has begun, whose
  headers and first bytes don't wait for it.
- **A shared install only exports.** Where several organizations share the install (`isSharedBySeveral`), the purpose is always `backup`:
  `startExport` refuses `move`, and `organization.readyWorkspace` and `organization.stopAtWork` refuse too (`refuseMove`), so nothing is held,
  readied or stopped for a move. The plan says it (`shared`), and the dialog offers no choice.
- **Held first, to move.** The dialog gets the workspace ready (`organization.readyWorkspace`): no new Job starts, and every session ends, each turn as it ends, which the dialog says before, naming those whose runner said they started something in the background (`workLeft`, `background`). It lists what is still at work, asks again every
  5 seconds, and goes on by itself once nothing is; the owner may stop the sessions, mark a runner gone or cancel, and after 10 minutes wait again. The export then holds it (`holdToMove`, over `workspace/hold.ts`), which commits before anything is read, so the file is the
  workspace's last state. That is refused while anything is at work (`refuseAtWork`), and nothing is held: see "Workspace hold" in [auth-and-deployment.md](auth-and-deployment.md) for what counts. What
  waits, for an answer, a consent, a budget or a place, travels as it is, but a Job's own wait (`jobs_wait`): what it waits for is checked against
  this install's Jobs and clock, so it stays, and its step says only that it waited (`wait`). The import ends it as can't be met: its agent is told so in
  its conversation, decides what to do next, and its step queues to go on (`Writer`). A workflow's wait step has no agent to tell. One for a time keeps
  its time: the import makes it a new wait for the same time, which the tick settles only once the workspace is released, taking Then
  once, however long ago that time passed. One for a row or a table's change ends as can't be met, `matched` "false" and `outcome`
  "unmet", taking Else, and its run goes on once the workspace is released. A workspace held already, for maintenance or by a download cut short, stays under the same hold.
- **Of the same hold.** To take its snapshot, the export locks the workspace's row `for update` and checks that its own hold stands, by its time; a release waits for that,
  or stops it (`underHold`). On PGlite, with one connection, the snapshot's own read of the hold says it. It is checked again as `exported_at` is set, which says why the workspace is held: released
  while it was checked, the export stops. A release clears both.
- **What a crash left under way, or a backup catches at work, never runs again by itself.** Nothing is under way in a workspace held to move, but a call its process died in: it
  may have run. A Tool step whose call hasn't ended is written failed, with its run, as one that may have run
  (`engine.fail.toolRestarted`, `cutAt`), and a session's call under way as `running`.
- **Told before a byte of it leaves.** The Audit row (`workspace.exported`: what for, and counts) is committed after the check and before the archive's first entry, so one the check
  refuses has none. The notice for each member goes with it, never before: a held workspace takes both, and nothing else, in that one transaction (`pastHold`, `tell`). So a held workspace is exported as a
  backup too, for whatever reason it is held, and a member is never told of a copy that wasn't made.
- **Everything goes, on a shared install too.** Decision: an export holds each member's private conversations, pages and memory wherever it
  is made, and the owner who exports can read them in the file. A shared install's copy carries only its owner's own sign-ins (`accounts`, above),
  and nothing else is left out. The dialog says so before the export, and every member is told by a notice before a byte of it leaves.
- **Webhooks' deliveries that came while it was held** (`held_deliveries`) are `items` their triggers still wait for, as they become here after a release: their Jobs start wherever the workspace goes on.
  One that comes after the file was read stays here, never deleted, and is replayed if the move is cancelled. `workspace.held` counts those the file lacks (`late`), which every page shows: once its file is whole, as its last bytes are read, the export marks the ones its
  read found (`held_deliveries.exported`), whatever time each was received at; one cut short, failed or cancelled keeps the marks of the last whole file. On PGlite that is the check's read, so one that came before the second may be
  counted and be in the file too, never the other way. The cap is the trigger's, those in the file included: past it, 503.
- **Of one moment.** `withWorkspace` reads all of it in one `REPEATABLE READ` transaction, read-only, open until the last byte. Better Auth's tables are
  read in a transaction of their login where they have one. On PGlite, which has one connection, everything else waits meanwhile,
  so the workspace is checked in one transaction, recorded, then read in another. It makes no temporary table, so the database's login needs no right the app hasn't.
- **As little in memory as the workspace is large.** Each stream is a cursor (`cursor.ts`): 500 rows or 4 MiB a page, whichever
  comes first, a larger row alone. What grows with the workspace is in typed arrays, outside the heap. What each thing is called in the
  archive (`names.ts`) is its id's 16 bytes and 5 more to find it by; one deleted since that is still named takes 16 and up to 7.5. The writer's own are 8 bytes for each
  record, and what `heldBytes` says of some kinds. `MAX_HELD_BYTES` bounds them all: the ids are counted as they are read, and a workspace past it is refused then.

  Measured on PostgreSQL 18, a whole export under a passphrase, in a container of 1 GB with the heap Node gives itself there (536 MB), beside
  220 MB of other objects. Of ten records, five are Audit rows, one of which names a Job of its own deleted since, three messages, one a row, and one a Job or its step:

  | Records | Heap at most, with the 220 MB | Arrays kept | Arrays at most, garbage included | The process at most, of 1,074 MB |
  | --- | --- | --- | --- | --- |
  | 2,400,000 | 371 MB | 88 MB | 176 MB | 693 MB |
  | 10,000,000 | 395 MB | 376 MB | 450 MB | 979 MB |

  The heap doesn't grow with the workspace; the arrays do, by 38 bytes a record here. By that, such a container has room for some 12 million records.
  These reach the reader's own ceiling first, at 10 million; the kinds that take least of it, at 16.7 million, need a larger container.

- **What no key opens is left out.** After a lost secret key the app goes on, and asks for each secret again. So does the copy: such a
  secret, or browser's subscription, isn't in it, and the plan lists it (`unopened`). Without the key that opens it, the notifications' key pair stays too.
- **The notifications' keys go with an install's one organization.** One shared by several organizations writes no pair ([bound to the install](#what-is-bound-to-the-install)).
- **Of one workspace.** Every table is read by the workspace's id or by what hangs on it (`scope.ts`). `people` are its members and whoever a
  record names; how someone signs in, and their browsers, only of who is in it now, and the sign-in of someone else than the owner who exports only if they belong to no other organization and several organizations don't share the install.
- **What is held moves too.** What an import holds for someone who hasn't accepted their invitation yet ([the load](#the-load)) is in the file as the
  records it was, among the others of their kinds (`exports/held.ts`), so the format has no kind for it and the reader checks it as any other. Their things name them, their
  triggers and schedules are on or off as the first file had them, a change that waits for one says so, and they have the profile, the sign-ins (none from an install several organizations share) and the role they were invited with. So the
  next import gives them everything where it is alone, and holds it again where it isn't. The workspace went on meanwhile: what someone took over is theirs, what is
  gone is as for any record that names it, and a held record that hung on it is left out. Someone who was given a role without accepting is one person in the file, with what they have and what is held for their
  address. Past the retention, only who they are, their role and what they made for everyone is left to move.
- **As it is read.** The response gives what `sealArchive` makes when the browser asks for more. What waits on disk is in `.exports`, in the
  folder of the install's files, encrypted (below), and emptied at each start. A browser that takes nothing for two minutes, or goes away, ends the export. A
  failure past the first byte cuts the response, and the reader refuses a file cut short. One export or check at a time in a process: a passphrase takes 256 MiB.

## The import

The file is uploaded, reviewed, then loaded. `organization.importStatus`, `importPart`, `importDiscard`, `importReview` (`imports/start.ts`) and
`importRun` (`imports/run.ts`) are the organization's owner's alone, never a Job's, and no agent's tool. Only `importRun` writes to the
workspace, with its Audit row (`workspace.imported`: what the file was for, and counts). The
screen is a page of steps (`LoadCopy.tsx`, `/settings/people/load`), which sends the file with `uploadCopy` (`lib/import-file.ts`): the browser keeps the name, the size and the date of the
file it began to send, and goes on with that one alone.

- **Where it may go.** Into an empty workspace, one with nothing but what every new one is made with (`NEW_HOLDS`), its built-in teams included: a row of any other table that names a workspace, another person, an invitation or a team of its own included, makes it not empty. Or into one that was moved away:
  exported to move, and held since. Nothing in the file says which workspace it is of, as an id of one is refused, so the review gives the name and the address the
  file has and the owner compares them. A workspace held for any other reason is refused.
- **What is loaded is what is staged when it is confirmed.** The load reads the file as it is staged then, and decides each account against the install as it is
  then. Nothing binds it to an earlier review: a second tab, or a workspace made in between, changes what the load does, and isn't guarded against.
- **Confirmed again**, as for an export: as an upload begins, for each review, and for the load. The parts in between ask for the owner's session alone, as an upload
  may last longer than a confirmation.
- **In parts.** Each is at most 8 MiB, held in memory as any upload is, and gives the offset it starts at. It must be where the last one ended (`importStatus`), else it
  is refused with that place, so a part sent twice is never there twice. `importStatus` also says why the workspace takes no file (`refused`). The resumable upload protocol's library (tus) isn't used: it has its
  own routes, ids and metadata, where this is one file for each workspace and owner, admitted as any procedure.
- **In the install's file store, encrypted, always.** Each part is a file of the store attachments are in, as it came (`staged.ts`), so any process takes the next one or
  reads them all. A row of `import_parts` says whose upload it is of, into which workspace, and where it goes. The upload's first bytes must be an age
  file's, so one that isn't encrypted is refused before any is written. A part is named by an id made here: nothing a request says is in a path. The passphrase
  is in the request that reads the file alone, and kept nowhere. The attachment sweep leaves the parts that have a row, and removes one that has none.
- **A ceiling on the disk.** All uploads together take at most 64 GiB, and leave 1 GiB of the disk free. Reading one keeps its entries once more, encrypted under a key of the
  process, beside an export's (`.exports`), so an upload may only grow while the disk has room for both. That is checked at each part, as one comes and as it is
  read. What is inside may take no more than the file's own size (`room`).
- **Kept a day** after its last part (`sweepImports`, each hour and at each start).
- **One review, load, export or check at a time** in a process, as each holds the ids of a workspace and a passphrase takes 256 MiB. A review or a load ends once whoever
  asked for it is gone. Neither makes a temporary table, or needs a right the app's login lacks.

### The new ids

`IdMap` (`imports/ids.ts`) gives each id of an archive one of this install. The organization, the workspace and the owner are the session's: the archive's
owner is whoever loads it. Any other is made of the product's own prefix, a start drawn for each kind and each map, and the
record's place in the file. So the ids of a kind go up in the file's order, which keeps rows made in the same microsecond in theirs, and no archive chooses one. What is gone
(`x1`) has a digest under a key of the map, so that two places still name the same thing.

`IdMap.record` puts them in every place of `IDS`, in the marks of texts, and in cells by their fields' types. It fails for an id without a new one.
`ids.test.ts` fails for a place left out: it goes through every record of the fixture, every schema, and every column of the database
that refers to a table, is called an id, or holds JSON, each with the place that gives it its ids or why it has none.

It takes 8 bytes for each record and 8 more for each field, outside the heap, so at most the reader's own ceiling for ids (128 MiB), beside it. Measured: 80.0 MB for
10,000,000 records, and nothing in the heap.

A subscription's enrollment has a new id too, and keeps the one its runner knows it by (`subscription_enrollments.enrolled_as`, null for one made here): the grant sent to a
runner names that one (`issueGrant`), the runner reports the plan's limits by it (`RunnerHub.personalLimits`), another export writes it again, and everything here, the Audit included, the new one. So nobody signs in again on a machine.

### The review

`reviewArchive` (`imports/review.ts`) says, as a stream of one answer:

| | What it says |
| --- | --- |
| `refused` | Why it would be: the reader's problems, no room on the disk, or files over what the organization may still keep |
| `counts` | How many records there are of each kind |
| `repairs` | What isn't loaded as it was: the first 1,000, and how many more |
| `from`, `to` | The name and the address of the file's workspace, and of the one it goes into, for the owner to compare |
| `stopOldSide` | A backup of a workspace at another address: it may still work there, and both would do the same work |
| `signInAgain` | At another address than the file's: the tools signed in by OAuth, and the connected apps. The apps too where the install holds another workspace |
| `runners` | Those not revoked, and whether each reconnects by itself, with the token it has at the same address, else its command (`withCommands`), of use once the copy is loaded |
| `accounts` | `alone`: how many complete accounts it makes. `shared`: whom it invites, by address, whether or not they have an account here, and how many private conversations, memories and pages wait until their person accepts with the file's address |
| `turnNotificationsOn` | How many browsers must turn notifications on again: the file has no key pair, or this install takes none (`adoptsPushKeys`) |

`alone` is an install that holds no other workspace, and that several organizations don't share. It is read from the install, never from the file. Names are listed up to 1,000 for each; of what is private to someone, only how
much there is.

### The load

`importRun` reviews the file again, as what the install holds may have changed, and refuses what the review would. Then `load` (`imports/run.ts`):

1. stores every file under its new id;
2. locks the workspace as a hold does, and refuses if it isn't what the review said it was: no longer empty or moved away, or no longer the install's only one;
3. empties it, as a deletion does (`deleteWorkspaceIn`), and keeps its id;
4. writes the accounts where it may, the roles, then every record (`Writer`, `imports/write.ts`), and the invitations;
5. writes the Audit row, tells every member of the workspace in their Inbox (`tellImported`), and releases it.

Steps 2 to 5 are one transaction, so a failure leaves the workspace, the accounts and the uploaded file as they were, and the files stored are removed. What the process couldn't
remove, as when it was killed, goes with the attachment sweep. Where Better Auth's tables are on a login of their own, the accounts commit first and
are taken back by a failure.

Each value is built from the parsed record, by the module that reverses what the export reads (`imports/values.ts`), never copied from a column. The
writer refuses nothing the product stores: what can't be as it was (a runner or a webhook that another workspace here has, a plugin's native files not read
again with the digest approved, an action only another version records) is loaded without it and listed with the review's repairs.
It holds as much at once as the reader does, and writes 500 rows at a time, whatever the size of the workspace.

**Whose things they are** (`imports/ground.ts`) depends on one fact the install reads of itself, whether it holds another workspace:

| Person in the file | Alone | With other workspaces |
| --- | --- | --- |
| The owner | Whoever loads it, whatever address the file gives, with everything private to them | The same |
| Anyone else in the workspace | Their account, complete: name, address, password hash, second factor (sealed again with this install's secret), verified or not, and the sign-in links that can be trusted (below). One already here, by address, isn't changed: they get their role and their things | An invitation with their role. No account, and nothing looks for one |
| Who left | Their name on what they made | A name, and what is private to them held |

**A provider's sign-in link** (`accounts` other than a password's) comes only with an account the import makes, and only when its provider names a person alike to every app: Google
(`SAME_TO_EVERY_APP`, `imports/people.ts`). Microsoft's id is an app's own (`sub`), or one of a tenant that isn't stored with it (`oid`), and nothing is known of any other provider's. One whose id the install has already, or
that two accounts of the file claim, stays behind too, as either would let one person in as another or neither in. The answer names each person whose link stayed (`signInAgain.people`): they sign in with the provider again.

**What is held** is in `held_records`: a record as the archive has it with its new ids, the person's address and the id the workspace's JSON names them by meanwhile. It is
a private conversation with every Job in it, a private memory, an own page and its widgets, a subscription, their last morning summary, and what a trigger of theirs had still to do. No procedure reads those; the
answer says only how many conversations, memories and pages wait for each. A held file's row belongs to nobody who can open it. They are kept as any private content is
([retention.md](retention.md)), and another export has them. For that one alone, their profile is held too, and how they signed in, sealed (`record_sealed`): accepting uses neither. Where several organizations share the install, an export never reads a held sign-in, so its person is invited where the copy is loaded. A held sign-in follows the retention as the other held data does: past it, the person is invited, and what they made stays held for them. Four more kinds hold no content (`held.ts`): `person`, who each one is; `authored`, the ids of what they made
for everyone, which is the owner's meanwhile, with their place in each team and the holds they set, which are nobody's; `named`, the rows whose JSON or words name them; and `off`, a schedule of theirs, a workflow's too, or a trigger that starts by itself, with whether it was on. It
stays off, says whom it waits for (`waitsFor`), and is turned on or put on its person's subscription by nobody (`checkWaiting`) who doesn't take it over, which ends the wait. A chat or a button of theirs
is `authored`, as anything they made for everyone: it stays on, as whoever starts it is whose Job it is.

**Given back** (`imports/join.ts`) as they accept an invitation to the workspace with that address, in the transaction that makes them a member (`grant`, `workspace/invitations.ts`):

1. everyone the workspace holds something for is locked, so that two who accept at once go one after the other;
2. their triggers and schedules that waited are theirs again, on or off as they were, each with its Audit row;
3. what they made names them (`PLACES`), where it still names whom the import put there, and so do the rows of `named`;
4. each held record goes through the import's own `Writer`, with their account's id in the place of the one that stood for them. The workspace went on meanwhile, so each key that names what is gone does what its deletion would have done (`Rows`, `late`);
5. their files' bytes are copied to their place in the store, where the old ones go once it commits, or the copies if it fails.

What names someone who still hasn't accepted is held for them in turn, so the order they come in changes nothing. Then what waited goes on, as after a release.
One place isn't held: a page's power to ask someone for an Approval (`askApproval`) loads asking only people who are here, and goes if it names none. Once they accept, a person who manages the workspace approves the page again to have it ask them: a power does less on the way, never more.

`importRun` answers, as a stream of one, with what is left to do:

| | What it says |
| --- | --- |
| `counts`, `repairs` | As the review, with what only the load can tell |
| `people` | Each `complete`, `invited` with the link to send them, whether this install e-mailed it (`emailed`: through the install's invitation e-mail, on the move's own allowance, once the load committed) and what is held for them, or `left` with what is held |
| `tokens` | Each access token of someone in the workspace, by its name and whose it is: none comes with the file, each is made again |
| `signInAgain`, `turnNotificationsOn` | As the review |
| `runners` | Whether each reconnects by itself, else the command that takes it to this install as itself (`dispand-runner move`); none where this install has no address a runner may use. `again`: another workspace here has its token, so its machine is paired anew, as another runner. The page asks `runners.list` until each is online |
| `stopOldSide` | As the review |

No e-mail goes out: the owner sends each link, for a week.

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
- **Setup:** `user`, `workspaces` (its name), `workspace_members` (roles), `workspace_invitations` (no token), `teams`, `team_members`, `team_permissions`, `access_grants`, `workspace_settings`, `harnesses`, `marketplaces`, `tools`, `plugins`, `plugin_files`, `plugin_native_files`, `skill_packages`, `skill_package_tools`, `skills`, `skill_files`, `skill_file_upstream`, what a plugin's keep of it in `tables` and `fields`, `agents`, `agent_skills`, `agent_tools`, `agent_tables`, `agent_consults`, `agent_escalations`, `agent_native_plugins`, `agent_tool_decisions`, `triggers`, `schedules`, `poll_items`, `held_deliveries`, `take_rows` (of the rows still in their table), `events` (those not yet matched or still waiting for a Job), `workflows` not deleted and their current `workflow_versions`, the workspace's `pages` and `page_versions`, shared `memories`, `spending_limits` but those of deleted triggers, `model_prices`, `runners` (what its CLIs report is left out: it says it again).
- **History and private records:** `events` but the changes of rows above, deleted `workflows`, earlier `workflow_versions` and those of deleted workflows, `spending_limits` of deleted triggers, a person's own `pages`, `widgets` (on those pages only), `page_pins`, private `memories`, `memory_revisions`, `runs`, `cases`, `step_runs`, `messages`, `message_parts`, `artifacts`, `artifact_consents`, `conversation_reads`, `run_limits`, `chat_queue`, `cloud_sessions`, `questions`, `proposals`, `setup_steps`, `plugin_conflicts`, `plugin_readings`, `roots`, `trigger_fires`, `schedule_fires`, `event_fires`, `polls`, `audit`, `spending`, `spending_calls`, `tool_effects`, `job_helpers`, `notes`, `held_records` (each as the record it was, of the setup and the install too: see [the export](#the-export)).
- **Bound to the install:** `account`, `two_factor` (with the password's account), `organizations`, `organization_members` (a person's role, with each), `subscription_enrollments`, `subscription_limits` (with its enrollment), `subscription_plan_caps`, `personal_grants`, `oauth_client`, `oauth_resource`, `oauth_client_resource`, `oauth_refresh_token`, `oauth_access_token`, `oauth_consent`, `connector_grants`, `push_keys`, `push_subscriptions`, `push_deliveries`, `push_failure_deliveries`, `note_push_deliveries`, `notification_settings`, `morning_summaries`, `email_sends`, `email_deliveries`, `email_failure_deliveries`.
- **Stay in the install:** `directory_skills` (a cache, read again by the next search: the community mark travels on each plugin and skill); `session`, `verification` (signed per install: everyone signs in again); `page_requests` and the Approvals that hang on them (an open request's `yes` and `no` are page calls whose inputs name rows and fields: the file counts those it leaves out, the load says how many, and each page asks again on the new install); `page_request_stops` (a person's stop of a page's requests, which stay: the page's new ones are theirs to stop again); `runner_pair_requests`, `subscription_challenges`, `spending_reservations`, `oauth_client_assertion` (they last minutes, and die with their request or process); `attachment_texts` (rebuilt from its file by the install that gets it: the pass that reads every table's file without a text reads it there); `access_tokens` (bound to the old address, and a risk in a file: each is named to make again, by its person's `tokens`); `import_parts` (an uploaded archive, which waits a day at most); `job_narrowings` (that a running Job holds private code, for its sessions' network: nothing runs while a workspace moves); `job_repositories` (what a running Job opened for its Git gateway: nothing runs while a workspace moves); `staged_pushes` (a running Job's push waiting for `publish_branch`, its pack in the file store: nothing runs while a workspace moves); `published_branches` (which branches Dispand published with a tool, and the commit it pushed last: on the new install an agent publishes a branch of its own again, and the record starts there); `take_decisions` (why a Take next list waits: of the install it waits on, and rewritten by its next pick there, a tick after the release); `tool_sign_ins`, `tool_sign_in_agents` (a person's own account on a tool is sealed for them and this install, and a key to that account elsewhere: each connects theirs again, and is asked again which agents may use it; a trigger that used one uses none until its owner opens that use again); `waits` (what a Job waits for is checked against this install's Jobs and clock: an open wait ends where the workspace lands, its agent told it can't be met there, but a workflow's wait step for a time, made again for the same time, see [the export](#the-export)).

## Adding a table or a field

A new table, or a new column that names something, fails a test until each list below says what becomes of it. Each is a
decision, so each place says why:

- **Where it goes:** `TABLES` (`tables.ts`) and its line above: carried with the setup, the history or what is bound to the
  install, or staying in the install, with why.
- **What the archive carries:** its record's schema (`setup.ts`, `history.ts`, `install.ts`), its writer (`exports/`) and its
  loader (`imports/write.ts`). A column that names something is in `COLUMNS` (`imports/ids.test.ts`) with what it names, and
  in `ids.ts` with its kind.
- **The hold:** a table that names a workspace gets the hold's triggers in a migration, or a line in `EXEMPT`
  (`workspace/hold-write.test.ts`) with whose it is.
- **An empty workspace:** `NEW_HOLDS` (`imports/start.ts`) takes only what every new workspace is made with; any other row
  that names the workspace makes it not empty.
- **Who sees it:** a new procedure is listed in `agents/private.test.ts` and `rpc/conversation-readers.test.ts`, and a new
  writer of what allows a private account in `triggers/private-grants.test.ts`.

## What it never holds

It does hold the workspace's secrets, and what its people and apps sign in with, in the `secrets/` folder only, which is why it is
only ever written inside an encrypted container. It never holds:

- a password itself, a token of a runner, a Job or a connected app, only the hashes the product keeps, or a browser's session;
- pairing codes and invitations' tokens, or a sign-in to Dispand or to a tool that is still under way;
- the transaction ids of changes, events and poll items (`xid`), and a wait's snapshot and database (`snapshot`, `system_id`): they mean
  nothing in another database. Loaded with none, an event or an item counts by its version alone, an item's numbered as it is loaded;
- the ids of the database, of users and of workspaces, but those below. Cells, files and other texts hold what people put in them, and are
  exported as they are.

These ids do travel as they are. An import looks no record up by one, and nothing is found by one outside its own Job, but what a
runner keeps: a CLI's session, in the folder `runKey` names, so no two steps have the same, and a subscription's sign-in (`enrolledAs`).

- what a provider signed (`raw`), and the name of a session's folder on its runner (`runKey`), above;
- the id of a node: a Job's first one has its trigger's (`def` of `jobs`, its edges included, and `nodeId` of `steps`), which an import
  makes its trigger's again (`Writer`), as what reads a conversation compares them, and a workflow's have those its editor gave them;
- a turn's: `turnId` of `steps`, `sessions` and what a message holds of a call, and `steerTurn` of `queued`;
- a call's that shows a row: `toolCall.callId` and `shown.callId` of `messages`;
- a session's name for its question: `sessionQuestion` of `questions` and of what a session waits on (`pending`);
- those of a session's last event (`lastEvent`), its turn's and its question's;
- a subscription's enrollment (`enrolledAs`), by which its runner keeps the sign-in;
- one of a thing that is gone, in what a step, a tool or an agent said of it: a step's `outputs`, a text or its JSON, and what a proposal's
  item made (`created`, `nameField`). While the thing is there, each is its mark;
- one that the reason a step or its Job failed names (`error`), there or not: the row that isn't in a step's table;
- a row's that a person typed in a workflow's step (its `rowId`, or a value): a value as a cell's, that names a row of its install alone.

What the product doesn't keep, an archive can't hold:

- **A plugin's marketplace entry as it was at its install.** Only the last sync's is stored, so `entry` is today's: when the
  marketplace changed it since, reading the installed commit with it may give other parts of the plugin, or none. What was made
  from the plugin (its skills with their files, its tools, its agents) has its own record and doesn't depend on it. The next
  update reads both anew.
- **Where native files were read, once a Job's update moved their plugin.** They travel instead, and an import never runs them, as
  nothing here read them: it leaves the plugin without native files until a manager approves it again.
