-- A skill directory search is an ordinary call now, as we decided, never an item of a proposal: every proposal that held one
-- goes, whatever its state (a search was a proposal of its own). An Approval asked for one stays, unattached: the agent's words
-- alone, still answerable, and its answer settles nothing. What the searches read (`directory_skills`) stays: it still marks
-- community installs.
UPDATE "questions" SET "proposal_id" = NULL WHERE "proposal_id" IN (SELECT "id" FROM "proposals" WHERE "items" @> '[{"tool": "skills_search"}]');--> statement-breakpoint
DELETE FROM "proposals" WHERE "items" @> '[{"tool": "skills_search"}]';
