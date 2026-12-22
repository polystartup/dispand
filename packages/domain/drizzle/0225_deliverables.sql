CREATE TABLE "deliverable_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"deliverable_id" text NOT NULL,
	"number" integer NOT NULL,
	"revision" text NOT NULL,
	"hash" text NOT NULL,
	"made_by" text NOT NULL,
	"user_id" text,
	"content" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deliverable_versions_number_key" UNIQUE("deliverable_id","number"),
	CONSTRAINT "deliverable_versions_made_by_check" CHECK ("deliverable_versions"."made_by" in ('user', 'job', 'mailbox'))
);
--> statement-breakpoint
CREATE TABLE "deliverables" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"tool_id" text,
	"draft_id" text NOT NULL,
	"account" text NOT NULL,
	"thread_id" text,
	"state" text DEFAULT 'draft' NOT NULL,
	"sent_at" timestamp with time zone,
	"hold" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deliverables_state_check" CHECK ("deliverables"."state" in ('draft', 'sent', 'sentElsewhere', 'gone'))
);
--> statement-breakpoint
ALTER TABLE "audit" DROP CONSTRAINT "audit_action_check";--> statement-breakpoint
ALTER TABLE "audit" DROP CONSTRAINT "audit_resource_type_check";--> statement-breakpoint
ALTER TABLE "deliverable_versions" ADD CONSTRAINT "deliverable_versions_deliverable_id_deliverables_id_fk" FOREIGN KEY ("deliverable_id") REFERENCES "public"."deliverables"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliverable_versions" ADD CONSTRAINT "deliverable_versions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliverables" ADD CONSTRAINT "deliverables_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliverables" ADD CONSTRAINT "deliverables_tool_id_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."tools"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deliverables_run_idx" ON "deliverables" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "deliverables_draft_idx" ON "deliverables" USING btree ("draft_id");--> statement-breakpoint
CREATE INDEX "deliverables_tool_idx" ON "deliverables" USING btree ("tool_id");--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_action_check" CHECK ("audit"."action" in ('job.created', 'job.queued', 'job.started', 'job.grantIssued', 'job.paused', 'job.turn', 'job.turnInterrupt', 'job.reopened', 'job.chatSelection', 'job.woken', 'job.steered', 'job.waiting', 'job.finished', 'job.failed', 'job.skipped', 'job.failureAcknowledged', 'checkpoint.reached', 'checkpoint.answered', 'question.asked', 'question.answered', 'question.awaitingConsent', 'question.consented', 'question.expired', 'question.refused', 'question.rerouted', 'question.unanswered', 'consult.asked', 'consult.ended', 'conversation.shared', 'conversation.unshared', 'conversation.stepTicked', 'conversation.stepUnticked', 'conversation.stepDeclined', 'conversation.setupPostponed', 'platform.call', 'tool.call', 'tool.moved', 'poll.run', 'poll.itemRetried', 'event.recorded', 'memory.written', 'agent.updated', 'agent.deleted', 'harness.created', 'harness.updated', 'harness.deleted', 'skill.created', 'skill.updated', 'skill.deleted', 'tool.created', 'tool.updated', 'tool.deleted', 'tool.signedIn', 'trigger.created', 'trigger.updated', 'trigger.deleted', 'trigger.urlReplaced', 'webhook.received', 'page.renamed', 'page.deleted', 'page.used', 'page.restored', 'plugin.installed', 'plugin.updated', 'plugin.uninstalled', 'plugin.decided', 'plugin.nativeGranted', 'plugin.nativeApproved', 'plugin.nativeWanted', 'plugin.nativeDeclined', 'plugin.nativeDeclineCleared', 'workspace.created', 'workspace.renamed', 'workspace.runnerRegistered', 'workspace.runnerRevoked', 'workspace.runnerPairingRefused', 'workspace.harnessMoved', 'workspace.subscriptionEnrolled', 'workspace.subscriptionEnded', 'workspace.memberRemoved', 'workspace.memberAssigned', 'workspace.organizationMemberRemoved', 'workspace.ownershipTransferred', 'workspace.personArchived', 'workspace.personPurged', 'workspace.personRestored', 'workspace.retentionChanged', 'workspace.organizationRenamed', 'workspace.deleted', 'workspace.strictPermissionsSwitched', 'workspace.contentRemoved', 'workspace.invited', 'workspace.invitationRevoked', 'workspace.invitationAccepted', 'profile.updated', 'profile.passwordReset', 'budget.set', 'budget.warned', 'budget.reached', 'budget.answered', 'budget.stopped', 'budget.resumed', 'budget.jobLimitReached', 'budget.jobLimitAnswered', 'connector.granted', 'connector.revoked', 'deliverable.created', 'deliverable.saved', 'deliverable.changed', 'deliverable.sent', 'deliverable.sendUnconfirmed'));--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_resource_type_check" CHECK ("audit"."resource_type" in ('job', 'root', 'question', 'consult', 'tool', 'skill', 'trigger', 'poll', 'table', 'row', 'field', 'agent', 'harness', 'proposal', 'plugin', 'marketplace', 'memory', 'artifact', 'page', 'workspace', 'user', 'budget', 'connector', 'deliverable'));