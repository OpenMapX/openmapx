---
impacts: [breaking, migration, operator-action]
---

## What changes

**System → Deployment** shows the service selection and the running API’s deployment settings. The Admin API and SDK no longer preview or generate Compose files or apply deployment settings. Configuration transfer accepts application and integration settings, provider order, bindings and protected integration credentials. It rejects deployment fields and service configuration.

Migration `0022` removes the saved deployment settings, obsolete previews, deployment jobs and domain-change authorizations. The operations agent no longer applies vault changes or replaces protected services for Admin domain changes.

## Who is affected

Operators, administrators and clients that generated configuration or moved deployment settings through Admin.

## Required action

Install beta with a fresh database and instance storage. Pre-beta configurations and backups have no upgrade path. Set `DOMAIN`, `ACME_EMAIL` and `OPENMAPX_REGION` in `infra/docker/.env` on the host. Review [domain recovery and deployment settings](https://docs.openmapx.org/install/configuration#deployment-settings) before running `openmapx compose render` and `openmapx system converge`. Configure services on the host and export a fresh application configuration file for transfer.
