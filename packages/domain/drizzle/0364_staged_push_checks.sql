-- A staging keeps its workspace (for its organization's files, read once its run is gone too) and the credential that
-- staged it. One staged before this has no credential to match: it can't be published, and the Job pushes again.
ALTER TABLE "staged_pushes" ADD COLUMN "workspace_id" text;--> statement-breakpoint
ALTER TABLE "staged_pushes" ADD COLUMN "mark" text;--> statement-breakpoint
UPDATE "staged_pushes" AS s SET "workspace_id" = r."workspace_id", "mark" = '' FROM "runs" AS r WHERE r."id" = s."run_id";--> statement-breakpoint
ALTER TABLE "staged_pushes" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "staged_pushes" ALTER COLUMN "mark" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "staged_pushes" ADD CONSTRAINT "staged_pushes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- A staged pack counts in its organization's files, as an attachment does (`dispand_files_usage`, 0101): refused past
-- the limit, given back when the row goes. Those staged before this are counted now, so giving them back adds up.
UPDATE "organizations" AS o SET "files_used_bytes" = o."files_used_bytes" + x."bytes"
  FROM (SELECT w."organization_id", sum(s."bytes") AS "bytes" FROM "staged_pushes" AS s JOIN "workspaces" AS w ON w."id" = s."workspace_id" GROUP BY w."organization_id") AS x
  WHERE o."id" = x."organization_id";--> statement-breakpoint
CREATE FUNCTION "dispand_staged_push_usage"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE "organizations" SET "files_used_bytes" = "files_used_bytes" + NEW."bytes"
      WHERE "id" = (SELECT "organization_id" FROM "workspaces" WHERE "id" = NEW."workspace_id")
        AND ("files_quota_bytes" IS NULL OR "files_used_bytes" + NEW."bytes" <= "files_quota_bytes");
    IF NOT FOUND THEN
      RAISE EXCEPTION 'files quota exceeded' USING ERRCODE = 'P0D02';
    END IF;
    RETURN NEW;
  END IF;
  UPDATE "organizations" SET "files_used_bytes" = "files_used_bytes" - OLD."bytes"
    WHERE "id" = (SELECT "organization_id" FROM "workspaces" WHERE "id" = OLD."workspace_id");
  RETURN OLD;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "staged_pushes_files_usage" AFTER INSERT OR DELETE ON "staged_pushes" FOR EACH ROW EXECUTE FUNCTION "dispand_staged_push_usage"();--> statement-breakpoint
ALTER TABLE "audit" DROP CONSTRAINT "audit_action_check";--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_action_check" CHECK ("audit"."action" in ('job.created', 'job.queued', 'job.started', 'job.grantIssued', 'job.subscriptionMoved', 'job.paused', 'job.turn', 'job.turnInterrupt', 'job.reopened', 'job.chatSelection', 'job.woken', 'job.steered', 'job.managersOnly', 'job.waiting', 'job.waitMet', 'job.waitTimedOut', 'job.waitUnmet', 'job.waitEnded', 'job.waitDeadline', 'job.finished', 'job.failed', 'job.skipped', 'job.failureAcknowledged', 'note.read', 'job.rerun', 'case.kept', 'case.deleted', 'cases.ran', 'checkpoint.reached', 'checkpoint.answered', 'question.asked', 'question.answered', 'question.awaitingConsent', 'question.consented', 'question.expired', 'question.refused', 'question.rerouted', 'question.unanswered', 'consult.asked', 'consult.ended', 'conversation.shared', 'conversation.unshared', 'conversation.stepTicked', 'conversation.stepUnticked', 'conversation.stepDeclined', 'conversation.setupPostponed', 'platform.call', 'tool.call', 'tool.uncertain', 'tool.settled', 'tool.pushStaged', 'tool.moved', 'poll.run', 'poll.itemRetried', 'event.recorded', 'table.imported', 'memory.written', 'agent.updated', 'agent.deleted', 'harness.created', 'harness.updated', 'harness.deleted', 'skill.created', 'skill.updated', 'skill.deleted', 'tool.created', 'tool.updated', 'tool.deleted', 'tool.signedIn', 'trigger.created', 'trigger.updated', 'trigger.deleted', 'trigger.urlReplaced', 'trigger.workflowSchedule', 'trigger.held', 'trigger.released', 'trigger.dropped', 'trigger.takenAgain', 'webhook.received', 'table.updated', 'page.renamed', 'page.deleted', 'page.used', 'page.restored', 'page.requestWithdrawn', 'page.requestsStopped', 'page.requestsResumed', 'plugin.installed', 'plugin.updated', 'plugin.uninstalled', 'plugin.decided', 'plugin.nativeGranted', 'plugin.nativeApproved', 'plugin.nativeWanted', 'plugin.nativeDeclined', 'plugin.nativeDeclineCleared', 'plugin.unscanned', 'plugin.autoUpdated', 'plugin.autoOn', 'plugin.autoOff', 'plugin.notesRead', 'setup.exported', 'workspace.created', 'workspace.renamed', 'workspace.runnerRegistered', 'workspace.runnerRevoked', 'workspace.runnerPairingRefused', 'workspace.runnerWaitStopped', 'workspace.harnessMoved', 'workspace.subscriptionEnrolled', 'workspace.subscriptionEnded', 'workspace.memberRemoved', 'workspace.memberAssigned', 'workspace.organizationMemberRemoved', 'workspace.ownershipTransferred', 'workspace.personArchived', 'workspace.personPurged', 'workspace.personRestored', 'workspace.retentionChanged', 'workspace.organizationRenamed', 'workspace.deleted', 'workspace.held', 'workspace.released', 'workspace.readying', 'workspace.readyingEnded', 'workspace.exported', 'workspace.imported', 'workspace.automationsHeld', 'workspace.automationsReleased', 'workspace.strictPermissionsSwitched', 'workspace.checkpointChanged', 'workspace.filesLimitChanged', 'workspace.releaseNotesOn', 'workspace.releaseNotesOff', 'workspace.contentRemoved', 'workspace.invited', 'workspace.invitationRevoked', 'workspace.invitationAccepted', 'team.created', 'team.updated', 'team.deleted', 'profile.updated', 'profile.passwordReset', 'profile.twoFactorEnabled', 'profile.twoFactorDisabled', 'profile.signedIn', 'profile.signedOut', 'profile.passwordChanged', 'profile.providerLinked', 'profile.providerUnlinked', 'budget.set', 'budget.warned', 'budget.reached', 'budget.answered', 'budget.stopped', 'budget.resumed', 'budget.jobLimitReached', 'budget.jobLimitAnswered', 'connector.granted', 'connector.revoked', 'audit.downloaded', 'token.created', 'token.revoked', 'token.ended', 'audit.earlier'));