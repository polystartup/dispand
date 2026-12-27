-- A held workspace (`workspaces.held_at`) doesn't change: every insert, update or delete of a row that is its own is
-- refused here, whatever path wrote it, but the deletion of a token (`access_tokens`, and a connected app's below). A
-- write takes the workspace's lock shared, then reads the hold; a hold or a release takes it alone first
-- (`workspace/hold.ts`). So a write either committed before the hold did, or is refused.
-- `p_ids`: the workspaces the statement's rows are of; none once their parent row is gone (a cascade's).
CREATE FUNCTION dispand_refuse_held(p_ids text[], p_table text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_id text;
  v_name text;
BEGIN
  IF pg_catalog.cardinality(p_ids) = 0 THEN
    RETURN;
  END IF;
  -- Its snapshot is older than the lock: it would read a hold that committed since as none.
  IF pg_catalog.current_setting('transaction_isolation') IN ('repeatable read', 'serializable') THEN
    RAISE EXCEPTION 'a workspace is written in a READ COMMITTED transaction only' USING ERRCODE = 'invalid_transaction_state';
  END IF;
  -- Always in one order: two transactions that write in the same workspaces never wait for each other through a hold's lock.
  FOREACH v_id IN ARRAY ARRAY(SELECT DISTINCT i COLLATE "C" FROM pg_catalog.unnest(p_ids) i ORDER BY 1) LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtext('dispand.hold'), pg_catalog.hashtext(v_id));
  END LOOP;
  -- A statement of its own, after the lock: it sees what committed while the lock was waited for.
  SELECT w.name INTO v_name FROM public.workspaces w
  WHERE w.id = ANY (p_ids) AND w.held_at IS NOT NULL AND NOT public.dispand_past_hold(w.id, p_table) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0D03', MESSAGE = 'workspace.held', DETAIL = v_name;
  END IF;
END $$;--> statement-breakpoint
-- The one exception, for the transaction that sets it (`pastHold`, `workspace/hold.ts`): the hold's own mark on the
-- workspace's row, with its Audit row, or the deletion of that whole workspace. And `migrate`, for the migrations'
-- transaction (`migrateDb`): a later one that rewrites rows must never keep the app from starting over a held workspace.
CREATE FUNCTION dispand_past_hold(p_id text, p_table text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(
    pg_catalog.current_setting('dispand.past_hold', true) IN ('migrate', 'delete:' || p_id)
      OR (pg_catalog.current_setting('dispand.past_hold', true) = 'mark:' || p_id AND p_table IN ('workspaces', 'audit')),
    false)
$$;--> statement-breakpoint
-- The workspace's own row: held before the statement or after it, so that only the exception holds, releases or deletes one.
CREATE FUNCTION dispand_held_workspace() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_name text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT f.name INTO v_name FROM former f WHERE f.held_at IS NOT NULL AND NOT public.dispand_past_hold(f.id, 'workspaces') LIMIT 1;
  END IF;
  IF v_name IS NULL THEN
    SELECT c.name INTO v_name FROM changed c WHERE c.held_at IS NOT NULL AND NOT public.dispand_past_hold(c.id, 'workspaces') LIMIT 1;
  END IF;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0D03', MESSAGE = 'workspace.held', DETAIL = v_name;
  END IF;
  PERFORM public.dispand_refuse_held(ARRAY(SELECT c.id FROM changed c), 'workspaces');
  RETURN NULL;
END $$;--> statement-breakpoint
-- One trigger function for each way a table names its workspace (`path`), made from one text, so that each one's
-- statement is planned once: `keys` are the columns that lead to it, `of` finds the workspace from them.
-- The triggers are per statement, on the rows it changed: a large import pays for one check, not one per row.
DO $do$
DECLARE
  p record;
  t text;
BEGIN
  FOR p IN SELECT * FROM (VALUES
    ('workspace', 'workspace_id', 'k.workspace_id', '',
      'access_tokens agents attachment_texts attachments audit cases connector_grants directory_skills email_sends events harnesses marketplaces memories morning_summaries page_requests pages personal_grants plugin_readings plugins roots runner_pair_requests runners runs skill_packages spending spending_calls spending_limits spending_reservations subscription_challenges subscription_enrollments subscription_limits subscription_plan_caps tables teams tool_sign_ins tools workflows workspace_invitations workspace_members workspace_settings'),
    ('run', 'run_id', 'r.workspace_id', 'JOIN public.runs r ON r.id = k.run_id', 'artifacts chat_queue email_failure_deliveries messages notes proposals setup_steps step_runs'),
    ('conversation', 'conversation_id', 'r.workspace_id', 'JOIN public.runs r ON r.id = k.conversation_id', 'conversation_reads'),
    ('step', 'step_run_id', 'r.workspace_id', 'JOIN public.step_runs s ON s.id = k.step_run_id JOIN public.runs r ON r.id = s.run_id', 'cloud_sessions'),
    ('message', 'message_id', 'r.workspace_id', 'JOIN public.messages m ON m.id = k.message_id JOIN public.runs r ON r.id = m.run_id', 'message_parts'),
    ('artifact', 'artifact_id', 'r.workspace_id', 'JOIN public.artifacts a ON a.id = k.artifact_id JOIN public.runs r ON r.id = a.run_id', 'artifact_consents'),
    -- A question is of a Job, or, a notice, of what was spent or of a plugin, or a page's request.
    ('question', 'run_id, spending_id, plugin_id, page_request_id', 'coalesce(r.workspace_id, s.workspace_id, g.workspace_id, pr.workspace_id)',
      'LEFT JOIN public.runs r ON r.id = k.run_id LEFT JOIN public.spending s ON s.id = k.spending_id LEFT JOIN public.plugins g ON g.id = k.plugin_id LEFT JOIN public.page_requests pr ON pr.id = k.page_request_id', 'questions'),
    ('asked', 'question_id', 'coalesce(r.workspace_id, s.workspace_id, g.workspace_id, pr.workspace_id)',
      'JOIN public.questions q ON q.id = k.question_id LEFT JOIN public.runs r ON r.id = q.run_id LEFT JOIN public.spending s ON s.id = q.spending_id LEFT JOIN public.plugins g ON g.id = q.plugin_id LEFT JOIN public.page_requests pr ON pr.id = q.page_request_id',
      'email_deliveries'),
    -- With the browser it reached: one a person turns off goes, whatever it was sent.
    ('delivery', 'question_id, subscription_id', 'coalesce(r.workspace_id, s.workspace_id, g.workspace_id, pr.workspace_id)',
      'JOIN public.push_subscriptions b ON b.id = k.subscription_id JOIN public.questions q ON q.id = k.question_id LEFT JOIN public.runs r ON r.id = q.run_id LEFT JOIN public.spending s ON s.id = q.spending_id LEFT JOIN public.plugins g ON g.id = q.plugin_id LEFT JOIN public.page_requests pr ON pr.id = q.page_request_id',
      'push_deliveries'),
    ('failure', 'run_id, subscription_id', 'r.workspace_id',
      'JOIN public.push_subscriptions b ON b.id = k.subscription_id JOIN public.runs r ON r.id = k.run_id', 'push_failure_deliveries'),
    ('note', 'note_id, subscription_id', 'r.workspace_id',
      'JOIN public.push_subscriptions b ON b.id = k.subscription_id JOIN public.notes n ON n.id = k.note_id JOIN public.runs r ON r.id = n.run_id', 'note_push_deliveries'),
    ('agent', 'agent_id', 'a.workspace_id', 'JOIN public.agents a ON a.id = k.agent_id',
      'agent_consults agent_escalations agent_native_plugins agent_skills agent_tables agent_tool_decisions agent_tools tool_sign_in_agents triggers'),
    ('trigger', 'trigger_id', 'a.workspace_id', 'JOIN public.triggers t ON t.id = k.trigger_id JOIN public.agents a ON a.id = t.agent_id',
      'event_fires poll_items polls trigger_fires'),
    ('table', 'table_id', 't.workspace_id', 'JOIN public.tables t ON t.id = k.table_id', 'fields rows'),
    ('workflow', 'workflow_id', 'w.workspace_id', 'JOIN public.workflows w ON w.id = k.workflow_id', 'schedule_fires schedules workflow_versions'),
    ('page', 'page_id', 'g.workspace_id', 'JOIN public.pages g ON g.id = k.page_id', 'page_pins page_versions widgets'),
    ('plugin', 'plugin_id', 'g.workspace_id', 'JOIN public.plugins g ON g.id = k.plugin_id', 'plugin_conflicts plugin_files plugin_native_files'),
    ('package', 'package_id', 'g.workspace_id', 'JOIN public.skill_packages g ON g.id = k.package_id',
      'skill_file_upstream skill_files skill_package_tools skills'),
    ('harness', 'harness_id', 'h.workspace_id', 'JOIN public.harnesses h ON h.id = k.harness_id', 'model_prices'),
    ('memory', 'memory_id', 'm.workspace_id', 'JOIN public.memories m ON m.id = k.memory_id', 'memory_revisions'),
    ('team', 'team_id', 't.workspace_id', 'JOIN public.teams t ON t.id = k.team_id', 'team_members')
  ) AS v(path, keys, of, found, tables) LOOP
    EXECUTE pg_catalog.format($f$
      CREATE FUNCTION public.%1$I() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
      BEGIN
        IF TG_OP = 'UPDATE' THEN
          PERFORM public.dispand_refuse_held(ARRAY(SELECT DISTINCT %3$s FROM (SELECT %2$s FROM former UNION SELECT %2$s FROM changed) k %4$s
            WHERE %3$s IS NOT NULL), TG_TABLE_NAME);
        ELSE
          PERFORM public.dispand_refuse_held(ARRAY(SELECT DISTINCT %3$s FROM (SELECT DISTINCT %2$s FROM changed) k %4$s
            WHERE %3$s IS NOT NULL), TG_TABLE_NAME);
        END IF;
        RETURN NULL;
      END $$ $f$, 'dispand_held_by_' || p.path, p.keys, p.of, p.found);
    FOREACH t IN ARRAY pg_catalog.string_to_array(p.tables, ' ') LOOP
      EXECUTE pg_catalog.format('CREATE TRIGGER dispand_held_insert AFTER INSERT ON public.%I REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION public.%I()', t, 'dispand_held_by_' || p.path);
      EXECUTE pg_catalog.format('CREATE TRIGGER dispand_held_update AFTER UPDATE ON public.%I REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION public.%I()', t, 'dispand_held_by_' || p.path);
      -- A script's token is deleted to revoke it, which a leaked one needs at once: a move leaves tokens behind anyway.
      IF t <> 'access_tokens' THEN
        EXECUTE pg_catalog.format('CREATE TRIGGER dispand_held_delete AFTER DELETE ON public.%I REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION public.%I()', t, 'dispand_held_by_' || p.path);
      END IF;
    END LOOP;
  END LOOP;
END $do$;--> statement-breakpoint
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "workspaces" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "workspaces" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_delete AFTER DELETE ON "workspaces" REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_workspace();--> statement-breakpoint
-- A connected app's tokens, whose `reference_id` is their grant: issued or rotated, they are a workspace's; ended, a
-- person's, which nothing may hold back. So a delete always passes, and so does an update that only ends one (`revoked`,
-- or its browser session gone). These tables may be written by a login of their own, which needs no new right: one that
-- can't read the grants or the workspaces isn't refused here, but by the token endpoint, which asks first (`connector/oauth.ts`).
CREATE FUNCTION dispand_held_by_grant() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT (pg_catalog.has_table_privilege('public.connector_grants', 'SELECT') AND pg_catalog.has_table_privilege('public.workspaces', 'SELECT')) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    PERFORM public.dispand_refuse_held(ARRAY(SELECT DISTINCT g.workspace_id FROM changed c JOIN public.connector_grants g ON g.id = c.reference_id
      WHERE NOT EXISTS (SELECT 1 FROM former f WHERE f.id = c.id
        AND pg_catalog.to_jsonb(f) - ARRAY['revoked', 'session_id'] = pg_catalog.to_jsonb(c) - ARRAY['revoked', 'session_id'])), TG_TABLE_NAME);
  ELSE
    PERFORM public.dispand_refuse_held(ARRAY(SELECT DISTINCT g.workspace_id FROM changed c JOIN public.connector_grants g ON g.id = c.reference_id), TG_TABLE_NAME);
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "oauth_access_token" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_grant();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "oauth_access_token" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_grant();--> statement-breakpoint
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "oauth_refresh_token" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_grant();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "oauth_refresh_token" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_grant();
