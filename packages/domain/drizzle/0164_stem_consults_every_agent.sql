-- Every Stem consults every agent its side allows, and escalates to nobody: its questions outside a chat go to its person.
UPDATE "agents" SET "consult_mode" = 'auto', "escalate_mode" = 'disabled', "prefer_agents" = false, "revision" = "revision" + 1 WHERE "built_in" = 'assistant';
