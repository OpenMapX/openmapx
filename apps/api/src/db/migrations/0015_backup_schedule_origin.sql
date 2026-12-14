-- The first eligible backup slot belongs to the instance, even before anyone signs up.
INSERT INTO attention_observation (key, since) VALUES ('backup-schedule-origin', now());
