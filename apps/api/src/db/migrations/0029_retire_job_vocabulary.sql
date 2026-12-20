ALTER TABLE "admin_job" DROP CONSTRAINT "admin_job_type_check";--> statement-breakpoint
ALTER TABLE "data_manager"."job" DROP CONSTRAINT "job_trigger_check";--> statement-breakpoint
DROP INDEX "admin_job_active_system_maintenance_key";--> statement-breakpoint
ALTER TABLE "platform_update_check" DROP COLUMN "resolve_operation_key";--> statement-breakpoint
ALTER TABLE "admin_job" ADD CONSTRAINT "admin_job_type_check" CHECK ("admin_job"."type" IN ('backup.copy.run', 'backup.schedule.run', 'configuration.apply', 'configuration.migration.apply', 'configuration.migration.preview', 'credential.import', 'data.operation.run', 'integration.binding.apply', 'integration.reload', 'service.restart', 'system.diagnostics.collect'));--> statement-breakpoint
ALTER TABLE "data_manager"."job" ADD CONSTRAINT "job_trigger_check" CHECK ("data_manager"."job"."trigger" IN ('api','cli','cron','bootstrap'));