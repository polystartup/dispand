-- Validates the checks 0137 and later migrations added NOT VALID, which never read the rows already
-- there. They are taken off (a write checks every check of its row, so a row two of them refuse
-- couldn't be repaired one column at a time), each row one of them refuses is repaired by one rule,
-- then each is added back as it was, checked against every row:
--   1. a nullable column: NULL, unless a unique key holds it;
--   2. where a row is in its life (a status, a state, a result): its ended or refused value, with what
--      ending sets beside it (an end time, a slot given back);
--   3. a setting: its default, or the nearest value in its range;
--   4. what a row is (a kind, a type, an operation, a role, an action): what the row's other columns
--      say it is, else the plain kind where a person's content stands on it (a text field, a page, a
--      fact), else, for a harness or a tool other rows need, a kind under which it calls nothing until
--      someone sets it up again; any other row is deleted, with only its own rows (a cascade, never a
--      column set to NULL elsewhere). A plugin of no marketplace is made generated first, one at a time, under the first name of
--      its own no generated plugin of its workspace holds (its name, else its name and a number).
-- Only the checks named here: a database's own others are left as they are.
DO $$
DECLARE
  c record;
  p record;
  candidate text;
  n integer;
BEGIN
  CREATE TEMPORARY TABLE value_checks ON COMMIT DROP AS
    SELECT con.conrelid::regclass AS tbl, con.conname,
      regexp_replace(regexp_replace(pg_get_constraintdef(con.oid), '^CHECK ', ''), ' NOT VALID$', '') AS holds, fix.repair
    FROM (VALUES
      -- 1. Nullable.
      ('agents_built_in_check', 'built_in = NULL'),
      ('harnesses_effort_check', 'effort = NULL'),
      ('harnesses_permission_mode_check', 'permission_mode = NULL'),
      ('step_runs_queue_class_check', 'queue_class = NULL, queued_at = NULL'),
      ('tools_oauth_status_check', 'oauth_status = NULL'),
      ('tools_transport_check', 'transport = NULL'),
      ('triggers_built_in_check', 'built_in = NULL'),
      -- 2. Ended or refused.
      ('audit_result_check', 'result = ''failed'''),
      ('chat_queue_state_check', 'state = ''failed'''),
      ('cloud_sessions_status_check', 'status = ''done'''),
      ('event_fires_status_check', 'status = ''refused'''),
      ('poll_items_status_check', 'status = ''refused'''),
      ('polls_status_check', 'status = ''failed'''),
      ('proposals_status_check', 'status = ''declined'', settled_at = coalesce(settled_at, now())'),
      ('questions_status_check', 'status = ''expired'''),
      ('roots_state_check', 'state = ''stopped'''),
      ('runs_status_check', 'status = ''failed'', finished_at = coalesce(finished_at, now())'),
      ('schedule_fires_status_check', 'status = ''refused'''),
      ('step_runs_status_check', 'status = ''failed'', finished_at = coalesce(finished_at, now()), working = false, queued_at = NULL, queue_class = NULL'),
      ('step_runs_turn_status_check', 'turn_status = ''unknown'''),
      ('step_runs_queued_with_class', 'queued_at = NULL, queue_class = NULL'),
      ('step_runs_working_not_queued', 'queued_at = NULL, queue_class = NULL'),
      ('trigger_fires_status_check', 'status = ''refused'''),
      -- 3. A setting.
      ('organizations_content_retention_range', 'content_retention_days = least(greatest(content_retention_days, 1), 3650)'),
      ('plugins_layout_check', 'layout = ''claude'''),
      ('push_subscriptions_language_check', 'language = ''en'''),
      ('questions_placement_check', 'placement = ''notifications'''),
      ('tools_auth_check', 'auth = ''none'''),
      ('triggers_concurrency_check', 'concurrency = ''parallel'''),
      -- 4. What the row is.
      ('harnesses_type_check', 'type = CASE WHEN runner_id IS NULL THEN ''cloud'' ELSE ''cli'' END'),
      ('plugins_source_check', 'source = ''marketplace'''),
      ('runs_source_check', 'source = CASE WHEN agent_id IS NULL THEN ''workflow'' ELSE ''agent'' END'),
      ('triggers_kind_check', 'kind = CASE WHEN config->>''kind'' IN (''schedule'', ''primitive'', ''poll'') THEN config->>''kind'' ELSE ''manual'' END'),
      ('fields_type_check', 'type = ''text'''),
      ('memories_type_check', 'type = ''fact'''),
      ('memory_revisions_type_check', 'type = ''fact'''),
      ('pages_kind_check', 'kind = ''page'''),
      ('marketplaces_kind_check', 'kind = ''marketplace'''),
      ('roots_kind_check', 'kind = ''user'''),
      ('harnesses_kind_check', 'type = ''cloud'', kind = ''openai-compatible'', runner_id = NULL, base_url = NULL, api_key_sealed = NULL'),
      ('tools_kind_check', 'kind = CASE WHEN runner_id IS NULL THEN ''http'' ELSE ''runner'' END, disabled = coalesce((SELECT jsonb_agg(a->>''name'') FROM jsonb_array_elements(actions) a), ''[]'')'),
      ('artifacts_format_check', NULL),
      ('audit_action_check', NULL),
      ('audit_resource_type_check', NULL),
      ('events_operation_check', NULL),
      ('messages_role_check', NULL),
      ('plugin_conflicts_kind_check', NULL),
      ('plugin_conflicts_status_check', NULL),
      ('questions_kind_check', NULL),
      ('questions_run_or_spending', NULL),
      ('subscription_enrollments_harness_check', NULL),
      -- A spending row's period is part of its key (NULLS NOT DISTINCT): it goes, with its own questions and reservations.
      ('spending_period_check', NULL)
    ) AS fix(conname, repair)
    JOIN pg_constraint con ON con.conname = fix.conname AND con.contype = 'c' AND con.connamespace = 'public'::regnamespace
    WHERE NOT con.convalidated;
  FOR c IN SELECT * FROM value_checks LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.tbl, c.conname);
  END LOOP;
  IF EXISTS (SELECT 1 FROM value_checks WHERE conname = 'plugins_source_check') THEN
    FOR p IN SELECT id, workspace_id, name FROM plugins
      WHERE source NOT IN ('marketplace', 'generated') AND marketplace_id IS NULL ORDER BY id
    LOOP
      candidate := p.name;
      n := 1;
      WHILE EXISTS (SELECT 1 FROM plugins WHERE workspace_id = p.workspace_id AND source = 'generated' AND name = candidate) LOOP
        n := n + 1;
        candidate := p.name || ' (' || n || ')';
      END LOOP;
      UPDATE plugins SET source = 'generated', name = candidate WHERE id = p.id;
    END LOOP;
  END IF;
  FOR c IN SELECT * FROM value_checks ORDER BY tbl::text, conname LOOP
    IF c.repair IS NULL THEN
      EXECUTE format('DELETE FROM %s WHERE NOT %s', c.tbl, c.holds);
    ELSE
      EXECUTE format('UPDATE %s SET %s WHERE NOT %s', c.tbl, c.repair, c.holds);
    END IF;
  END LOOP;
  FOR c IN SELECT * FROM value_checks LOOP
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I CHECK %s', c.tbl, c.conname, c.holds);
  END LOOP;
  DROP TABLE value_checks;
END $$;
