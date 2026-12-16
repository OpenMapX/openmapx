DELETE FROM "admin_action_reauthentication" WHERE purpose = 'transit.credential.update';--> statement-breakpoint
DELETE FROM "service_secret" WHERE owner_extension_id IS NULL;--> statement-breakpoint
DELETE FROM "service_config" WHERE service_id IN ('dawarich-app', 'dawarich-sidekiq', 'dawarich-postgis');--> statement-breakpoint
ALTER TABLE "transit_credential_preview" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "transit_credential_preview" CASCADE;--> statement-breakpoint
ALTER TABLE "admin_action_reauthentication" DROP CONSTRAINT "admin_action_reauthentication_purpose_check";--> statement-breakpoint
ALTER TABLE "admin_action_reauthentication" ADD CONSTRAINT "admin_action_reauthentication_purpose_check" CHECK ("admin_action_reauthentication"."purpose" in ('user.email.verify', 'user.password.set', 'user.password_reset.send', 'user.invitation.send', 'credential.export', 'credential.import', 'platform.domain.apply', 'privacy.export'));