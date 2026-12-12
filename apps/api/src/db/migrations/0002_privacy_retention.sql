ALTER TABLE "data_subject_request" ADD COLUMN "preservation_user_id" text;--> statement-breakpoint
DELETE FROM configuration_migration_preview p
WHERE p.consumed_by_job_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM admin_job j WHERE j.id = p.consumed_by_job_id);
--> statement-breakpoint
ALTER TABLE "configuration_migration_preview" ADD CONSTRAINT "configuration_migration_preview_consumed_by_job_id_fkey" FOREIGN KEY ("consumed_by_job_id") REFERENCES "public"."admin_job"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_subject_request" ADD CONSTRAINT "data_subject_request_preservation_user_id_fkey" FOREIGN KEY ("preservation_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "configuration_migration_preview_consumed_by_job_id_idx" ON "configuration_migration_preview" USING btree ("consumed_by_job_id");--> statement-breakpoint
CREATE INDEX "data_subject_request_preservation_user_id_idx" ON "data_subject_request" USING btree ("preservation_user_id");
--> statement-breakpoint
UPDATE subject_erasure_pending
SET last_error = NULL
WHERE last_error IS NOT NULL;
--> statement-breakpoint
UPDATE attention_item
SET detail = NULL
WHERE source = 'privacy' AND key LIKE 'subject-erasure-pending:%'
  AND detail LIKE '% Last error: %';
