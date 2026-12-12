ALTER TABLE "data_subject_request" ADD COLUMN "legacy_link_digest" text;--> statement-breakpoint
-- The database cannot compare encrypted locators. Bind each existing exact
-- locator to its linked account even after ON DELETE SET NULL.
UPDATE data_subject_request
SET legacy_link_digest = encode(sha256(convert_to(id::text || ':' || user_id, 'UTF8')), 'hex')
WHERE user_id IS NOT NULL AND locator_type = 'user_id' AND locator_ciphertext IS NOT NULL;
