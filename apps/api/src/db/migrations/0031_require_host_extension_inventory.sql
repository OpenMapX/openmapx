ALTER TABLE "installed_extension" DROP CONSTRAINT "installed_extension_installation_kind_check";--> statement-breakpoint
ALTER TABLE "installed_extension" DROP CONSTRAINT "installed_extension_standalone_provenance_check";--> statement-breakpoint
ALTER TABLE "installed_integration" DROP CONSTRAINT "installed_integration_source_type_check";--> statement-breakpoint
ALTER TABLE "installed_extension" DROP CONSTRAINT "installed_extension_installed_by_user_id_fkey";
--> statement-breakpoint
ALTER TABLE "installed_integration" DROP CONSTRAINT "installed_integration_installed_by_user_id_fkey";
--> statement-breakpoint
DROP INDEX "installed_extension_installed_by_user_id_idx";--> statement-breakpoint
DROP INDEX "installed_integration_installed_by_user_id_idx";--> statement-breakpoint
ALTER TABLE "installed_extension" ALTER COLUMN "last_operation_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "installed_extension" ALTER COLUMN "manifest" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "installed_integration" ALTER COLUMN "repository" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "installed_integration" ALTER COLUMN "last_transaction_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "installed_extension" DROP COLUMN "installation_kind";--> statement-breakpoint
ALTER TABLE "installed_extension" DROP COLUMN "provenance";--> statement-breakpoint
ALTER TABLE "installed_extension" DROP COLUMN "installed_by_user_id";--> statement-breakpoint
ALTER TABLE "installed_integration" DROP COLUMN "source_type";--> statement-breakpoint
ALTER TABLE "installed_integration" DROP COLUMN "installed_by_user_id";