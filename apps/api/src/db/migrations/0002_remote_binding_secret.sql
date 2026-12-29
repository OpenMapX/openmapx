CREATE TABLE "remote_binding_secret" (
	"binding_key" text PRIMARY KEY NOT NULL,
	"extension_id" text NOT NULL,
	"declaration" text NOT NULL,
	"generation" uuid NOT NULL,
	"ciphertext" text NOT NULL,
	"iv" text NOT NULL,
	"tag" text NOT NULL,
	"key_version" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "remote_binding_secret" ADD CONSTRAINT "remote_binding_secret_extension_id_installed_extension_id_fk" FOREIGN KEY ("extension_id") REFERENCES "public"."installed_extension"("id") ON DELETE cascade ON UPDATE no action;