---
impacts: [breaking, migration, operator-action]
---

## What changes

Service and transit feed credentials are set on the host. **System → Services → Credentials** lists the variables to set. **Data → Transit → Credentials** points to the host file. Register the managed Dawarich sign-in client and rotate its secret from the host. Users review a consent request at sign-in.

The Admin API no longer writes service credentials, reads or publishes feed keys, or provisions Dawarich. Protected credential transfer covers integration credentials only. Migration `0021` removes the transit credential previews and authorizations, service credentials outside extension ownership and the saved Dawarich configuration. The operations agent no longer inspects Dawarich credentials.

## Who is affected

Operators and scripts that configured service secrets, managed Dawarich or transit feed keys in Admin. Integration settings, credentials and provider order remain editable there. Users still connect their personal timelines in OpenMapX.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

Run `chmod 600 infra/docker/.env` before adding service secrets. Set [service credentials](https://docs.openmapx.org/install/managing-services/) in `infra/docker/.env` and run `openmapx services update <id>`. Use `openmapx data generate-api-keys` and fill in `infra/docker/secrets/transitous-api-keys/api-keys.json` for restricted feeds. Follow the [Dawarich guide](https://docs.openmapx.org/guides/dawarich/) to register the client, set matching secrets and verify sign-in.
