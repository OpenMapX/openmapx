---
impacts: [breaking]
---

## What changes

Data Manager now runs every transit step itself. The operations agent no longer
stops, restarts or recreates MOTIS, reloads the feed proxy, or reads or writes
the catalog pins.

- MOTIS always keeps two dataset slots, and `MOTIS_TWO_SLOT` is gone. Both MOTIS
  containers mount `infra/docker/data/motis` and run a small wrapper that serves
  the slot their alias names. To switch slots, Data Manager points the alias at
  the other slot. The wrapper stops the old server before it starts a new one
  and records the slot it serves in `serving-live.json` or
  `serving-staging.json`. A candidate that does not serve is rolled back to the
  previous slot.
- The feed proxy checks a new configuration with `nginx -t` and reloads only a
  valid one, when Data Manager asks through
  `infra/docker/data/motis-feed-proxy/control`.
- Data Manager mounts `infra/docker/catalog-pins` and is its only writer. It
  selects the pins its release ships while the store is empty, keeps
  proposals there and selects a pair once its activation serves. The API reads
  the pins in effect and the feed-credential requirements from Data Manager.
- The **Transit feed credentials** page no longer warns that saved credentials
  have not been applied yet. Data Manager reports the credentials it reads, not
  the revision the host applied.
- A catalog validation no longer records the MOTIS image digest, and the data
  inventory no longer flags a pending pin proposal. Review proposals under
  **Data → Transit → Catalog**.

## Who is affected

Every installation that runs MOTIS or manages transit catalog pins. Pins, proposals, slot layouts and
MOTIS directories from earlier builds are not read or converted.

## Required action

Install fresh, as `update-system-fresh-install.md` describes. Remove
`MOTIS_TWO_SLOT` and `MOTIS_IMAGE_DIGEST` from `infra/docker/.env`; they are no
longer read.
