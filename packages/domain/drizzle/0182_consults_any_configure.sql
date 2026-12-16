-- A consult still held behind Stem's first-consult Approval never goes: the Job that asked may consult nobody any more, so the
-- next start refuses it, and the Job goes on. Nor does one of a Stem's Jobs in no conversation, unless its person let it consult
-- any agent, not only those with `configure`: it may have read Stem's own memory, private since 0181, and the workspace reads what
-- such a Job consults. A conversation whose person chose "Don't consult" keeps to it, an ended one included: they may continue it.
UPDATE "runs" AS r SET "snapshot" = r."snapshot" || '{"consults": []}'::jsonb FROM "agents" a
	WHERE a."id" = r."agent_id" AND a."built_in" = 'assistant' AND r."snapshot" IS NOT NULL
	AND (r."consult_decision" = 'decline' OR (r."status" IN ('running', 'waiting') AND (
		(r."conversation_id" IS NULL AND r."consult_decision" IS DISTINCT FROM 'continue-steering') OR EXISTS (
			SELECT 1 FROM "questions" q WHERE q."run_id" = r."id" AND q."status" = 'pending' AND q."session_id" IS NULL AND q."payload"->>'toolName' = 'consult_confirm'))));--> statement-breakpoint
-- That Approval is gone. Those rows hold a raw payload nothing shows any more, and one still waiting would hold its step.
DELETE FROM "questions" WHERE "session_id" IS NULL AND "payload"->>'kind' = 'permission' AND "payload"->>'toolName' = 'consult_confirm';--> statement-breakpoint
-- The same events already have their `question.asked` and `question.answered` rows.
DELETE FROM "audit" WHERE "action" IN ('consult.confirmAsked', 'consult.continued', 'consult.declined');--> statement-breakpoint
-- A Stem's scheduled Job is started by no one: with "May escalate" on, its questions reach the Stem's person, and no one else: whom it once listed went with the mode.
DELETE FROM "agent_escalations" USING "agents" a WHERE a."id" = "agent_id" AND a."built_in" = 'assistant' AND a."escalate_mode" = 'disabled';--> statement-breakpoint
UPDATE "agents" SET "escalate_mode" = 'whitelist', "revision" = "revision" + 1 WHERE "built_in" = 'assistant' AND "escalate_mode" = 'disabled';--> statement-breakpoint
-- One such question already waiting was asked of them as if they had started the Job: they keep it, as the Stem's creator. A chat's is its person's already.
UPDATE "questions" AS q SET "route" = q."route" || '{"hop": 2, "reason": "noFit"}' FROM "runs" r JOIN "agents" a ON a."id" = r."agent_id"
	WHERE r."id" = q."run_id" AND a."built_in" = 'assistant' AND q."status" = 'pending' AND q."route"->>'hop' = '0' AND r."conversation_id" IS NULL
	AND r."cause"->>'kind' NOT IN ('user', 'stem');--> statement-breakpoint
ALTER TABLE "audit" DROP CONSTRAINT "audit_action_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_consult_decision_check";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "consult_decision";--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_action_check" CHECK ("audit"."action" in ('job.created', 'job.queued', 'job.started', 'job.grantIssued', 'job.paused', 'job.turn', 'job.turnInterrupt', 'job.reopened', 'job.chatSelection', 'job.woken', 'job.steered', 'job.waiting', 'job.finished', 'job.failed', 'job.skipped', 'job.failureAcknowledged', 'checkpoint.reached', 'checkpoint.answered', 'question.asked', 'question.answered', 'question.awaitingConsent', 'question.consented', 'question.expired', 'question.refused', 'question.rerouted', 'question.unanswered', 'consult.asked', 'consult.ended', 'platform.call', 'tool.call', 'tool.moved', 'poll.run', 'poll.itemRetried', 'event.recorded', 'memory.written', 'agent.updated', 'harness.updated', 'skill.updated', 'tool.updated', 'tool.signedIn', 'trigger.created', 'trigger.updated', 'trigger.deleted', 'plugin.decided', 'plugin.nativeGranted', 'plugin.nativeApproved', 'plugin.nativeWanted', 'plugin.nativeDeclined', 'plugin.nativeDeclineCleared', 'workspace.created', 'workspace.renamed', 'workspace.runnerRegistered', 'workspace.runnerRevoked', 'workspace.harnessMoved', 'workspace.subscriptionEnrolled', 'workspace.subscriptionEnded', 'workspace.memberRemoved', 'workspace.memberAssigned', 'workspace.organizationMemberRemoved', 'workspace.ownershipTransferred', 'workspace.personArchived', 'workspace.personPurged', 'workspace.personRestored', 'workspace.retentionChanged', 'workspace.contentRemoved', 'workspace.invited', 'workspace.invitationRevoked', 'workspace.invitationAccepted', 'profile.updated', 'budget.set', 'budget.warned', 'budget.reached', 'budget.answered', 'budget.stopped', 'budget.resumed', 'budget.jobLimitReached', 'budget.jobLimitAnswered'));