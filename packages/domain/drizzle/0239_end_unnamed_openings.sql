-- What a trigger was opened for is the private tools its owner's page, or a proposal's card, named. Those stored before weren't kept from what it
-- named: each trigger is opened for none, until its owner allows it on its page.
UPDATE "triggers" SET "private_opened_for" = '[]'::jsonb WHERE "private_opened_for" <> '[]'::jsonb;
