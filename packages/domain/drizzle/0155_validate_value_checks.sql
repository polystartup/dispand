-- Validates the checks 0137 and later migrations added NOT VALID, which never read the rows already
-- there. They are taken off (a write checks every check of its row, so a row two of them refuse
-- couldn't be repaired one column at a time), each row one of them refuses is repaired by one rule,
-- then each is added back as it was, checked against every row:
--   1. a nullable column: NULL;
--   2. where a row is in its life (a status, a state, a result): its ended or refused value, with what
--      ending sets beside it (an end time, a slot given back);
--   3. a setting: its default, or the nearest value in its range;
--   4. what a row is (a kind, a type, an operation, a role, an action): what the row's other columns
--      say it is, else the plain kind where a person's content stands on it (a text field, a page, a
--      fact), else, for a harness or a tool other rows need, a kind under which it calls nothing until
--      someone sets it up again; any other row, or one whose repair would take a value a unique index
--      holds (a second generated plugin of a name), is deleted.
-- Only the checks named here: a database's own others are left as they are.
DO $$
DECLARE
  c record;
BEGIN
  CREATE TEMPORARY TABLE value_checks ON COMMIT DROP AS
    SELECT con.conrelid::regclass AS tbl, con.conname,
      regexp_replace(regexp_replace(pg_get_constraintdef(con.oid), '^CHECK ', ''), ' NOT VALID$', '') AS holds, fix.repair, fix.gone
    FROM (VALUES
      -- 1. Nullable.
      ('agents_built_in_check', 'built_in = NULL', NULL::text),
      ('harnesses_effort_check', 'effort = NULL', NULL),
      ('harnesses_permission_mode_check', 'permission_mode = NULL', NULL),
      ('spending_period_check', 'period = NULL', NULL),
      ('step_runs_queue_class_check', 'queue_class = NULL, queued_at = NULL', NULL),
      ('tools_oauth_status_check', 'oauth_status = NULL', NULL),
      ('tools_transport_check', 'transport = NULL', NULL),
      ('triggers_built_in_check', 'built_in = NULL', NULL),
      -- 2. Ended or refused.
      ('audit_result_check', 'result = ''failed''', NULL),
      ('chat_queue_state_check', 'state = ''failed''', NULL),
      ('cloud_sessions_status_check', 'status = ''done''', NULL),
      ('event_fires_status_check', 'status = ''refused''', NULL),
      ('poll_items_status_check', 'status = ''refused''', NULL),
      ('polls_status_check', 'status = ''failed''', NULL),
      ('proposals_status_check', 'status = ''declined'', settled_at = coalesce(settled_at, now())', NULL),
      ('questions_status_check', 'status = ''expired''', NULL),
      ('roots_state_check', 'state = ''stopped''', NULL),
      ('runs_status_check', 'status = ''failed'', finished_at = coalesce(finished_at, now())', NULL),
      ('schedule_fires_status_check', 'status = ''refused''', NULL),
      ('step_runs_status_check', 'status = ''failed'', finished_at = coalesce(finished_at, now()), working = false, queued_at = NULL, queue_class = NULL', NULL),
      ('step_runs_turn_status_check', 'turn_status = ''unknown''', NULL),
      ('step_runs_queued_with_class', 'queued_at = NULL, queue_class = NULL', NULL),
      ('step_runs_working_not_queued', 'queued_at = NULL, queue_class = NULL', NULL),
      ('trigger_fires_status_check', 'status = ''refused''', NULL),
      -- 3. A setting.
      ('organizations_content_retention_range', 'content_retention_days = least(greatest(content_retention_days, 1), 3650)', NULL),
      ('plugins_layout_check', 'layout = ''claude''', NULL),
      ('push_subscriptions_language_check', 'language = ''en''', NULL),
      ('questions_placement_check', 'placement = ''notifications''', NULL),
      ('tools_auth_check', 'auth = ''none''', NULL),
      ('triggers_concurrency_check', 'concurrency = ''parallel''', NULL),
      -- 4. What the row is.
      ('harnesses_type_check', 'type = CASE WHEN runner_id IS NULL THEN ''cloud'' ELSE ''cli'' END', NULL),
      ('plugins_source_check', 'source = ''marketplace''', 'marketplace_id IS NULL'),
      ('runs_source_check', 'source = CASE WHEN agent_id IS NULL THEN ''workflow'' ELSE ''agent'' END', NULL),
      ('triggers_kind_check', 'kind = CASE WHEN config->>''kind'' IN (''schedule'', ''primitive'', ''poll'') THEN config->>''kind'' ELSE ''manual'' END', NULL),
      ('fields_type_check', 'type = ''text''', NULL),
      ('memories_type_check', 'type = ''fact''', NULL),
      ('memory_revisions_type_check', 'type = ''fact''', NULL),
      ('pages_kind_check', 'kind = ''page''', NULL),
      ('marketplaces_kind_check', 'kind = ''marketplace''', NULL),
      ('roots_kind_check', 'kind = ''user''', NULL),
      ('harnesses_kind_check', 'type = ''cloud'', kind = ''openai-compatible'', runner_id = NULL, base_url = NULL, api_key_sealed = NULL', NULL),
      ('tools_kind_check', 'kind = CASE WHEN runner_id IS NULL THEN ''http'' ELSE ''runner'' END, disabled = coalesce((SELECT jsonb_agg(a->>''name'') FROM jsonb_array_elements(actions) a), ''[]'')', NULL),
      ('artifacts_format_check', NULL, NULL),
      ('audit_action_check', NULL, NULL),
      ('audit_resource_type_check', NULL, NULL),
      ('events_operation_check', NULL, NULL),
      ('messages_role_check', NULL, NULL),
      ('plugin_conflicts_kind_check', NULL, NULL),
      ('plugin_conflicts_status_check', NULL, NULL),
      ('questions_kind_check', NULL, NULL),
      ('questions_run_or_spending', NULL, NULL),
      ('subscription_enrollments_harness_check', NULL, NULL)
    ) AS fix(conname, repair, gone)
    JOIN pg_constraint con ON con.conname = fix.conname AND con.contype = 'c' AND con.connamespace = 'public'::regnamespace
    WHERE NOT con.convalidated;
  FOR c IN SELECT * FROM value_checks LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.tbl, c.conname);
  END LOOP;
  FOR c IN SELECT * FROM value_checks ORDER BY tbl::text, conname LOOP
    IF c.repair IS NULL OR c.gone IS NOT NULL THEN
      EXECUTE format('DELETE FROM %s WHERE NOT %s AND %s', c.tbl, c.holds, coalesce(c.gone, 'true'));
    END IF;
    IF c.repair IS NOT NULL THEN
      EXECUTE format('UPDATE %s SET %s WHERE NOT %s', c.tbl, c.repair, c.holds);
    END IF;
  END LOOP;
  FOR c IN SELECT * FROM value_checks LOOP
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I CHECK %s', c.tbl, c.conname, c.holds);
  END LOOP;
  DROP TABLE value_checks;
END $$;
