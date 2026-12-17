CREATE TABLE "setup_steps" (
	"id" text PRIMARY KEY NOT NULL,
	"position" integer GENERATED ALWAYS AS IDENTITY (sequence name "setup_steps_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"run_id" text NOT NULL,
	"title" text NOT NULL,
	"note" text,
	"instructions" jsonb NOT NULL,
	"required" boolean NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"changed_at" timestamp with time zone,
	CONSTRAINT "setup_steps_state_check" CHECK ("setup_steps"."state" in ('open', 'done'))
);
--> statement-breakpoint
ALTER TABLE "audit" DROP CONSTRAINT "audit_action_check";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "setup_wake_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "setup_steps" ADD CONSTRAINT "setup_steps_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "setup_steps_run_idx" ON "setup_steps" USING btree ("run_id","position");--> statement-breakpoint
CREATE INDEX "runs_setup_wake_idx" ON "runs" USING btree ("setup_wake_at") WHERE "runs"."setup_wake_at" is not null;--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_action_check" CHECK ("audit"."action" in ('job.created', 'job.queued', 'job.started', 'job.grantIssued', 'job.paused', 'job.turn', 'job.turnInterrupt', 'job.reopened', 'job.chatSelection', 'job.woken', 'job.steered', 'job.waiting', 'job.finished', 'job.failed', 'job.skipped', 'job.failureAcknowledged', 'checkpoint.reached', 'checkpoint.answered', 'question.asked', 'question.answered', 'question.awaitingConsent', 'question.consented', 'question.expired', 'question.refused', 'question.rerouted', 'question.unanswered', 'consult.asked', 'consult.ended', 'conversation.shared', 'conversation.unshared', 'conversation.stepTicked', 'conversation.stepUnticked', 'platform.call', 'tool.call', 'tool.moved', 'poll.run', 'poll.itemRetried', 'event.recorded', 'memory.written', 'agent.updated', 'agent.deleted', 'harness.updated', 'skill.updated', 'tool.updated', 'tool.signedIn', 'trigger.created', 'trigger.updated', 'trigger.deleted', 'page.renamed', 'page.deleted', 'page.used', 'page.restored', 'plugin.decided', 'plugin.nativeGranted', 'plugin.nativeApproved', 'plugin.nativeWanted', 'plugin.nativeDeclined', 'plugin.nativeDeclineCleared', 'workspace.created', 'workspace.renamed', 'workspace.runnerRegistered', 'workspace.runnerRevoked', 'workspace.harnessMoved', 'workspace.subscriptionEnrolled', 'workspace.subscriptionEnded', 'workspace.memberRemoved', 'workspace.memberAssigned', 'workspace.organizationMemberRemoved', 'workspace.ownershipTransferred', 'workspace.personArchived', 'workspace.personPurged', 'workspace.personRestored', 'workspace.retentionChanged', 'workspace.strictPermissionsSwitched', 'workspace.contentRemoved', 'workspace.invited', 'workspace.invitationRevoked', 'workspace.invitationAccepted', 'profile.updated', 'budget.set', 'budget.warned', 'budget.reached', 'budget.answered', 'budget.stopped', 'budget.resumed', 'budget.jobLimitReached', 'budget.jobLimitAnswered'));