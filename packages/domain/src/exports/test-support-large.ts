// Run by `large.test.ts` in a process with a small heap: exports a workspace whose rows, and events of them, are as large as
// the product stores, and prints the bytes it wrote of each.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { recordsEntry } from "../archive/format.ts";
import { writeArchive } from "../archive/write.ts";
import { CELL_LIMITS, MAX_FIELDS } from "../data/fields.ts";
import { closeDb, createDb } from "../db/client.ts";
import * as db from "../db/schema.ts";
import { newId } from "../ids.ts";
import { inScope } from "../db/scope.ts";
import { createSecretBox } from "../secrets.ts";
import { withWorkspace } from "./workspace.ts";

const [, , url, ...counts] = process.argv;
const [rows, events] = counts.map(Number) as [number, number];
const at = await createDb(url!);
const [organizationId, workspaceId, tableId, ownerId] = ["org_large", "ws_large", newId("tbl"), "ada"];
await at.insert(db.user).values({ id: ownerId, name: "Ada", email: "ada@example.com" });
await at.insert(db.organizations).values({ id: organizationId, name: "Large" });
await at.insert(db.workspaces).values({ id: workspaceId, organizationId, name: "Large" });
await at.insert(db.tables).values({ id: tableId, workspaceId, ownerId, name: "Texts", primitive: true });
const fields = Array.from({ length: MAX_FIELDS }, (_, position) => ({ id: newId("fld"), tableId, ownerId, name: `Text ${position}`, position }));
await at.insert(db.fields).values(fields.map((f) => ({ ...f, type: f.position === 0 ? ("text" as const) : ("long-text" as const) })));
// Made by the database, which compresses them: each is sixty megabytes once it is given.
const cells = sql`(select jsonb_object_agg(id, repeat('漢', ${CELL_LIMITS["long-text"]}::int)) from ${db.fields} where type = 'long-text')`;
for (let i = 0; i < rows; i++)
  await at.execute(sql`insert into ${db.rows} (id, table_id, owner_id, "values") select ${newId("row")}, ${tableId}, ${ownerId}, ${cells}`);
for (let i = 0; i < events; i++)
  await at.insert(db.events).values({
    ...{ id: newId("evt"), workspaceId, ownerId, tableId, rowId: newId("row"), operation: "updated", changedFieldIds: [], processedAt: new Date() },
    ...{ before: cells as never, after: cells as never, actor: { type: "user", userId: ownerId } },
  });

// What the app itself uses of the heap, 220 MB, what is loaded here included.
const app: string[] = [];
while (process.memoryUsage().heapUsed < 220e6) app.push(Buffer.alloc(1e6, app.length).toString("latin1"));

const from = {
  ...{ db: at, authDb: at, workspaceId, organizationId, ownerId, address: "https://dispand.test", secrets: createSecretBox(randomBytes(32)) },
  files: { stream: () => Promise.resolve(null) } as never,
  // No one here signs in with a second factor: nothing is opened with it.
  auth: { $context: Promise.resolve({ secretConfig: randomBytes(32).toString("hex") }) } as never,
};
const written: Record<string, number> = {};
// In the owner's scope, as the product exports.
await inScope({ userId: ownerId, organizationId, workspaceId }, () =>
  withWorkspace(from, (model) =>
    writeArchive(
      {
        async add(name, bytes) {
          written[name] = 0;
          for await (const piece of bytes instanceof Uint8Array ? [bytes] : bytes) written[name] += piece.length;
        },
      },
      model,
      "dispand 0.1.0",
    ),
  ),
);
await closeDb(at);
if (app.length === 0) throw new Error("Nothing was left for the app");
process.stdout.write(JSON.stringify({ rows: written[recordsEntry("rows")], events: written[recordsEntry("events")] }));
