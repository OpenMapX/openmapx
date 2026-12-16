DELETE FROM "admin_action_reauthentication" WHERE purpose = 'platform.domain.apply';--> statement-breakpoint
DELETE FROM "system_setting" WHERE key = 'platform.configuration';--> statement-breakpoint
DELETE FROM "configuration_migration_preview";--> statement-breakpoint
DELETE FROM "admin_job" WHERE type IN ('platform.apply', 'compose.render');--> statement-breakpoint
ALTER TABLE "platform_configuration_preview" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "platform_configuration_preview" CASCADE;--> statement-breakpoint
ALTER TABLE "admin_action_reauthentication" DROP CONSTRAINT "admin_action_reauthentication_purpose_check";--> statement-breakpoint
ALTER TABLE "admin_job" DROP CONSTRAINT "admin_job_type_check";--> statement-breakpoint
ALTER TABLE "system_setting" DROP CONSTRAINT "system_setting_key_check";--> statement-breakpoint
ALTER TABLE "configuration_migration_preview" DROP CONSTRAINT "configuration_migration_preview_consumed_by_job_id_fkey";
--> statement-breakpoint
DROP INDEX "configuration_migration_preview_consumed_by_job_id_idx";--> statement-breakpoint
ALTER TABLE "admin_action_reauthentication" DROP COLUMN "auth_policy_revision";--> statement-breakpoint
ALTER TABLE "configuration_migration_preview" DROP COLUMN "consumed_by_job_id";--> statement-breakpoint
ALTER TABLE "session_auth_assurance" DROP COLUMN "origin_independent_password_login";--> statement-breakpoint
ALTER TABLE "admin_action_reauthentication" ADD CONSTRAINT "admin_action_reauthentication_purpose_check" CHECK ("admin_action_reauthentication"."purpose" in ('user.email.verify', 'user.password.set', 'user.password_reset.send', 'user.invitation.send', 'credential.export', 'credential.import', 'privacy.export'));--> statement-breakpoint
ALTER TABLE "admin_job" ADD CONSTRAINT "admin_job_type_check" CHECK ("admin_job"."type" IN ('backup.copy.run', 'backup.schedule.run', 'configuration.apply', 'configuration.migration.apply', 'configuration.migration.preview', 'credential.import', 'data.operation.run', 'extension.disable', 'extension.enable', 'extension.install', 'extension.purge', 'extension.remove', 'integration.binding.apply', 'integration.reload', 'service.apply', 'service.restart', 'system.diagnostics.collect', 'system.update'));--> statement-breakpoint
ALTER TABLE "system_setting" ADD CONSTRAINT "system_setting_key_check" CHECK ("system_setting"."key" in ('auth.emailVerificationRequired','auth.sessionDurationHours','auth.twoFaEnabled','auth.passwordMinLength','email.fromAddress','emaillabs.smtpAccount','smtp.host','smtp.port','smtp.user','smtp.security','basemap.provider','osmQuery.primaryEngine','osmQuery.allowPublicOverpass','dataUse.allowNonCommercial','dataUse.allowGreyArea','extensions.catalogSource','extensions.revocationCheck','extensions.prereleaseOptIn','updates.automaticCheck','legal.controller.name','legal.controller.street','legal.controller.postalCode','legal.controller.city','legal.controller.country','legal.controller.email','legal.controller.phone','legal.dataRequestEmail','legal.hosting.provider','legal.hosting.locations','legal.supervisoryAuthority.name','legal.supervisoryAuthority.url','legal.deploymentJurisdiction','legal.privacySources','retention.serverLogDays','retention.privacyCaseDays','retention.auditLogDays','retention.adminJobDays','operations.notifySeverity','operations.notifyEmail'));