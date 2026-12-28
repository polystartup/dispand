CREATE TABLE "waits" (
	"id" text PRIMARY KEY NOT NULL,
	"step_run_id" text NOT NULL,
	"run_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"run_ids" text[],
	"match" text,
	"floor" text,
	"due_at" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"met_by" text,
	"session_id" text,
	"checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "waits_kind_check" CHECK ("waits"."kind" in ('time', 'linked')),
	CONSTRAINT "waits_match_check" CHECK ("waits"."match" in ('all', 'any')),
	CONSTRAINT "waits_state_check" CHECK ("waits"."state" in ('waiting', 'met', 'timedOut', 'unmet', 'ended', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "audit" DROP CONSTRAINT "audit_action_check";--> statement-breakpoint
ALTER TABLE "waits" ADD CONSTRAINT "waits_step_run_id_step_runs_id_fk" FOREIGN KEY ("step_run_id") REFERENCES "public"."step_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waits" ADD CONSTRAINT "waits_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waits" ADD CONSTRAINT "waits_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "waits_open_step_idx" ON "waits" USING btree ("step_run_id") WHERE "waits"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX "waits_due_idx" ON "waits" USING btree ("due_at") WHERE "waits"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX "waits_workspace_idx" ON "waits" USING btree ("workspace_id") WHERE "waits"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX "waits_run_idx" ON "waits" USING btree ("run_id");--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_action_check" CHECK ("audit"."action" in ('job.created', 'job.queued', 'job.started', 'job.grantIssued', 'job.subscriptionMoved', 'job.paused', 'job.turn', 'job.turnInterrupt', 'job.reopened', 'job.chatSelection', 'job.woken', 'job.steered', 'job.managersOnly', 'job.waiting', 'job.waitMet', 'job.waitTimedOut', 'job.waitUnmet', 'job.waitEnded', 'job.finished', 'job.failed', 'job.skipped', 'job.failureAcknowledged', 'note.read', 'job.rerun', 'case.kept', 'case.deleted', 'cases.ran', 'checkpoint.reached', 'checkpoint.answered', 'question.asked', 'question.answered', 'question.awaitingConsent', 'question.consented', 'question.expired', 'question.refused', 'question.rerouted', 'question.unanswered', 'consult.asked', 'consult.ended', 'conversation.shared', 'conversation.unshared', 'conversation.stepTicked', 'conversation.stepUnticked', 'conversation.stepDeclined', 'conversation.setupPostponed', 'platform.call', 'tool.call', 'tool.moved', 'poll.run', 'poll.itemRetried', 'event.recorded', 'table.imported', 'memory.written', 'agent.updated', 'agent.deleted', 'harness.created', 'harness.updated', 'harness.deleted', 'skill.created', 'skill.updated', 'skill.deleted', 'tool.created', 'tool.updated', 'tool.deleted', 'tool.signedIn', 'trigger.created', 'trigger.updated', 'trigger.deleted', 'trigger.urlReplaced', 'trigger.workflowSchedule', 'trigger.held', 'trigger.released', 'trigger.dropped', 'trigger.takenAgain', 'webhook.received', 'table.updated', 'page.renamed', 'page.deleted', 'page.used', 'page.restored', 'page.requestWithdrawn', 'plugin.installed', 'plugin.updated', 'plugin.uninstalled', 'plugin.decided', 'plugin.nativeGranted', 'plugin.nativeApproved', 'plugin.nativeWanted', 'plugin.nativeDeclined', 'plugin.nativeDeclineCleared', 'plugin.unscanned', 'plugin.autoUpdated', 'plugin.autoOn', 'plugin.autoOff', 'plugin.notesRead', 'setup.exported', 'workspace.created', 'workspace.renamed', 'workspace.runnerRegistered', 'workspace.runnerRevoked', 'workspace.runnerPairingRefused', 'workspace.harnessMoved', 'workspace.subscriptionEnrolled', 'workspace.subscriptionEnded', 'workspace.memberRemoved', 'workspace.memberAssigned', 'workspace.organizationMemberRemoved', 'workspace.ownershipTransferred', 'workspace.personArchived', 'workspace.personPurged', 'workspace.personRestored', 'workspace.retentionChanged', 'workspace.organizationRenamed', 'workspace.deleted', 'workspace.held', 'workspace.released', 'workspace.readying', 'workspace.readyingEnded', 'workspace.exported', 'workspace.imported', 'workspace.strictPermissionsSwitched', 'workspace.checkpointChanged', 'workspace.filesLimitChanged', 'workspace.releaseNotesOn', 'workspace.releaseNotesOff', 'workspace.contentRemoved', 'workspace.invited', 'workspace.invitationRevoked', 'workspace.invitationAccepted', 'team.created', 'team.updated', 'team.deleted', 'profile.updated', 'profile.passwordReset', 'profile.twoFactorEnabled', 'profile.twoFactorDisabled', 'profile.signedIn', 'profile.signedOut', 'profile.passwordChanged', 'profile.providerLinked', 'profile.providerUnlinked', 'budget.set', 'budget.warned', 'budget.reached', 'budget.answered', 'budget.stopped', 'budget.resumed', 'budget.jobLimitReached', 'budget.jobLimitAnswered', 'connector.granted', 'connector.revoked', 'audit.downloaded', 'token.created', 'token.revoked', 'token.ended', 'audit.earlier'));--> statement-breakpoint
-- A wait is its workspace's, as any row of it (`0302_hold_triggers`): no Job starts or settles one while it is held.
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "waits" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "waits" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_delete AFTER DELETE ON "waits" REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();
