import { type SQL, sql } from "drizzle-orm";
import { accessible, type Caller } from "../access/check.ts";
import { everyone, ownersAloneAt } from "../access/kinds.ts";
import { workflows } from "../db/schema.ts";

/** What a Private workflow is called to everyone else: its name may say what it is about. A Custom one, to whoever its list leaves out. */
export const PRIVATE_WORKFLOW = "Private workflow";
export const RESTRICTED_WORKFLOW = "A restricted workflow";
const closedName = sql<string>`case when ${ownersAloneAt(workflows.access)} then ${PRIVATE_WORKFLOW} else ${RESTRICTED_WORKFLOW} end`;

/** Whether `reader` may open the workflow of the row, as a condition. */
export const opensWorkflow = (reader: Caller): SQL => sql`(${accessible("workflow", reader, "view")}) is true`;

/** A workflow's name as `reader` is told it; null where there is no workflow (`string` where every row is one). */
export const workflowNameFor = <T extends string | null = string | null>(reader: Caller) =>
  sql<T>`case when ${workflows.id} is not null and not ${opensWorkflow(reader)} then ${closedName} else ${workflows.name} end`;

/** A workflow's name for what others read, outliving any reader's check (an overseer's list, a plugin's notes): a Private one's never; null where there is no workflow. */
export const recordedWorkflowName = sql<string>`case when ${workflows.id} is null or ${everyone("workflow")} then ${workflows.name} else ${closedName} end`;
