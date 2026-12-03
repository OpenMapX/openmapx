create table __SCHEMA__.item (
  id text primary key,
  title text not null,
  lng double precision not null,
  lat double precision not null,
  updated_at timestamptz not null default now()
);
