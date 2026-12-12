ALTER TABLE "data_subject_request" ADD COLUMN "legacy_link_digest" text;--> statement-breakpoint
-- The database cannot compare encrypted locators. Bind each existing exact
-- locator to its linked account even after ON DELETE SET NULL.
UPDATE data_subject_request
SET legacy_link_digest = encode(sha256(convert_to(id::text || ':' || user_id, 'UTF8')), 'hex')
WHERE user_id IS NOT NULL AND locator_type = 'user_id' AND locator_ciphertext IS NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION openmapx_erase_user_residue() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  -- NULL for an empty value, so a substring test can never match every row.
  erased_id text := nullif(OLD.id, '');
  erased_email text := nullif(lower(OLD.email), '');
  -- The address as a whole word: no address character may come directly
  -- before it, and neither a further label nor a hostname character after
  -- it, so deleting bob@example.com leaves alice.bob@example.com and
  -- bob@example.com.evil alone. Matched case-insensitively with ~*.
  erased_email_re text := CASE WHEN erased_email IS NOT NULL THEN
    '(?<![[:alnum:].!#$%&''*+/=?^_`{|}~-])'
    || regexp_replace(erased_email, '([^[:alnum:]@_-])', '\\\1', 'g')
    || '(?![[:alnum:]-]|\.[[:alnum:]])' END;
  -- Better Auth's emailed code for a change of address names the account,
  -- not its current address.
  erased_change_prefix text := 'change-email-otp-' || erased_id || ':';
BEGIN
  -- Privacy cases keep their history and record that the account is gone.
  UPDATE data_subject_request
  SET account_state = 'deleted', version = version + 1, updated_at = now()
  WHERE (user_id = OLD.id OR preservation_user_id = OLD.id) AND account_state <> 'deleted';
  -- Better Auth's pending challenges for the account or its email. Its
  -- emailed codes are stored as `<type>-otp-<address>` with the address in
  -- lower case, and as `change-email-otp-<account id>:<new address>` for a
  -- change of address. Plain comparisons, not patterns, so no character of
  -- the address or the id can widen the match.
  DELETE FROM verification
  WHERE value = OLD.id
     OR lower(identifier) = erased_email
     OR lower(identifier) = lower('change-email:' || OLD.id || ':' || OLD.email)
     OR lower(identifier) IN ('sign-in-otp-' || erased_email,
                              'email-verification-otp-' || erased_email,
                              'forget-password-otp-' || erased_email,
                              'change-email-otp-' || erased_email)
     OR (left(identifier, length(erased_change_prefix)) = erased_change_prefix
         AND strpos(substr(identifier, length(erased_change_prefix) + 1), ':') = 0);
  -- Audit rows stay as the record of what happened, without the person.
  UPDATE admin_audit_log SET actor_user_id = NULL, ip_address = NULL, user_agent = NULL
  WHERE actor_user_id = OLD.id;
  UPDATE admin_audit_log SET target_id = NULL
  WHERE target_type = 'user' AND target_id = OLD.id;
  -- In jsonb the string values are tested too: in the text form an escape
  -- such as \n would stand directly before the address. The substring test
  -- first keeps the regular expressions off rows that cannot match.
  UPDATE admin_audit_log SET details = NULL
  WHERE position(erased_id in details::text) > 0
     OR (position(erased_email in lower(details::text)) > 0
         AND (details::text ~* erased_email_re
              OR EXISTS (SELECT FROM jsonb_path_query(details, 'strict $.**') AS item(value)
                         WHERE jsonb_typeof(item.value) = 'string'
                           AND item.value #>> '{}' ~* erased_email_re)));
  DELETE FROM app_log
  WHERE position(erased_id in message) > 0
     OR position(erased_id in metadata::text) > 0
     OR (position(erased_email in lower(message)) > 0 AND message ~* erased_email_re)
     OR (position(erased_email in lower(metadata::text)) > 0
         AND (metadata::text ~* erased_email_re
              OR EXISTS (SELECT FROM jsonb_path_query(metadata, 'strict $.**') AS item(value)
                         WHERE jsonb_typeof(item.value) = 'string'
                           AND item.value #>> '{}' ~* erased_email_re)));
  -- A pending administrator confirmation of an action on this account.
  DELETE FROM admin_action_reauthentication
  WHERE purpose LIKE 'user.%' AND target_id = OLD.id;
  -- An impersonation session must not outlive the administrator who started
  -- it as an ordinary-looking session of the impersonated account.
  DELETE FROM session WHERE impersonated_by = OLD.id;
  -- Integrations that hold data about the account erase it after the commit;
  -- each gets one pending erasure the API works off.
  INSERT INTO subject_erasure_pending (integration_id, subject_user_id)
  SELECT integration_id, OLD.id FROM integration_subject_handler
  ON CONFLICT DO NOTHING;
  RETURN OLD;
END $$;
