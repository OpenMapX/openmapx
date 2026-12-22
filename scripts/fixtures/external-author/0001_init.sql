CREATE TABLE ext_replay_observatory.item (
  id text PRIMARY KEY,
  title text NOT NULL,
  credit text NOT NULL
);
INSERT INTO ext_replay_observatory.item (id, title, credit)
VALUES ('observatory', 'Observatory', 'Fixture archive 1');
