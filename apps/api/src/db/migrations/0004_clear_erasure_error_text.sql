UPDATE subject_erasure_pending
SET last_error = NULL
WHERE last_error IS NOT NULL;
--> statement-breakpoint
UPDATE attention_item
SET detail = NULL
WHERE source = 'privacy' AND key LIKE 'subject-erasure-pending:%'
  AND detail LIKE '% Last error: %';
