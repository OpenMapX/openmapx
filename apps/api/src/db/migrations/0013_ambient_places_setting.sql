CREATE TABLE "data_manager"."ambient_places_setting" (
	"singleton" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"enabled" boolean NOT NULL,
	CONSTRAINT "ambient_places_setting_singleton_check" CHECK ("data_manager"."ambient_places_setting"."singleton" = 1)
);
