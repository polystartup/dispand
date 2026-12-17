CREATE TABLE "page_versions" (
	"page_id" text NOT NULL,
	"version" integer NOT NULL,
	"code" text NOT NULL,
	"agent_id" text,
	"approved_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "page_versions_page_id_version_pk" PRIMARY KEY("page_id","version")
);
--> statement-breakpoint
ALTER TABLE "audit" DROP CONSTRAINT "audit_action_check";--> statement-breakpoint
ALTER TABLE "audit" DROP CONSTRAINT "audit_resource_type_check";--> statement-breakpoint
ALTER TABLE "pages" ALTER COLUMN "owner_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "page_versions" ADD CONSTRAINT "page_versions_page_id_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_versions" ADD CONSTRAINT "page_versions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_versions" ADD CONSTRAINT "page_versions_approved_by_user_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "page_versions_agent_idx" ON "page_versions" USING btree ("agent_id");--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_action_check" CHECK ("audit"."action" in ('job.created', 'job.queued', 'job.started', 'job.grantIssued', 'job.paused', 'job.turn', 'job.turnInterrupt', 'job.reopened', 'job.chatSelection', 'job.woken', 'job.steered', 'job.waiting', 'job.finished', 'job.failed', 'job.skipped', 'job.failureAcknowledged', 'checkpoint.reached', 'checkpoint.answered', 'question.asked', 'question.answered', 'question.awaitingConsent', 'question.consented', 'question.expired', 'question.refused', 'question.rerouted', 'question.unanswered', 'consult.asked', 'consult.ended', 'conversation.shared', 'conversation.unshared', 'platform.call', 'tool.call', 'tool.moved', 'poll.run', 'poll.itemRetried', 'event.recorded', 'memory.written', 'agent.updated', 'agent.deleted', 'harness.updated', 'skill.updated', 'tool.updated', 'tool.signedIn', 'trigger.created', 'trigger.updated', 'trigger.deleted', 'page.renamed', 'page.deleted', 'plugin.decided', 'plugin.nativeGranted', 'plugin.nativeApproved', 'plugin.nativeWanted', 'plugin.nativeDeclined', 'plugin.nativeDeclineCleared', 'workspace.created', 'workspace.renamed', 'workspace.runnerRegistered', 'workspace.runnerRevoked', 'workspace.harnessMoved', 'workspace.subscriptionEnrolled', 'workspace.subscriptionEnded', 'workspace.memberRemoved', 'workspace.memberAssigned', 'workspace.organizationMemberRemoved', 'workspace.ownershipTransferred', 'workspace.personArchived', 'workspace.personPurged', 'workspace.personRestored', 'workspace.retentionChanged', 'workspace.strictPermissionsSwitched', 'workspace.contentRemoved', 'workspace.invited', 'workspace.invitationRevoked', 'workspace.invitationAccepted', 'profile.updated', 'budget.set', 'budget.warned', 'budget.reached', 'budget.answered', 'budget.stopped', 'budget.resumed', 'budget.jobLimitReached', 'budget.jobLimitAnswered'));--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_resource_type_check" CHECK ("audit"."resource_type" in ('job', 'root', 'question', 'consult', 'tool', 'skill', 'trigger', 'poll', 'table', 'row', 'field', 'agent', 'harness', 'proposal', 'plugin', 'marketplace', 'memory', 'artifact', 'page', 'workspace', 'user', 'budget'));