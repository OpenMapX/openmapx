---
impacts: [security, operator-action]
---

## What changes

The API receives its declared deployment inputs, integration overrides (including credentials and the enabled switch) and nonsecret service overrides. Other entries in `infra/docker/.env` stay out of its environment, including `MARTIN_DB_PASSWORD`, `NOMINATIM_DB_PASSWORD`, `TRANSITOUS_ALERT_GH_TOKEN` and `MOTIS_ELEVATORS_AUTH`. Backend extensions still share the API's own credentials.

## Who is affected

Check custom deployments that used arbitrary environment names in API code. In particular, the deployment file can no longer override `NODE_ENV`, `OPENMAPX_ROOT_DIR`, `DOCKER_INFRA_DIR` or `OPENMAPX_INTEGRATION_CODE_CACHE_DIR`. The API uses the image's production settings and the mounted secrets key. The host still reads `OPENMAPX_ENABLED_SERVICES` and reports the selection to the API.

## Required action

Move custom integration inputs to declared settings or credentials. Review `OPENMAPX_ALLOW_PRIVATE_FEED_HOSTS` before updating. It now permits matching private feed destinations in Data Manager as well as the API. Remove unneeded entries. After rendering, recreate the API and apply the Data Manager change with `openmapx system converge`. A restart keeps the old environment.

For standalone Transitous jobs and MOTIS imports, replace `TRANSITOUS_API_KEYS_FILE` with `TRANSITOUS_API_KEYS_PATH`. Managed deployments already use the latter.
