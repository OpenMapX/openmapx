---
impacts: [operator-action]
---

## What changes

Without `OPENMAPX_ALLOWED_REGIONS`, data jobs in Admin may use the region set as `OPENMAPX_REGION`. Before, they could use only `europe/germany`, whatever region the instance used. Instances without either setting still allow `europe/germany`.

## Who is affected

Instances that set `OPENMAPX_REGION` to another region than `europe/germany`, do not set `OPENMAPX_ALLOWED_REGIONS`, and refresh Germany from Admin.

## Required action

To keep refreshing Germany from Admin, list every region that administrators may use in `infra/docker/.env`, for example `OPENMAPX_ALLOWED_REGIONS=europe/monaco,europe/germany`, and apply the configuration as in [Deployment settings](https://docs.openmapx.org/install/configuration#deployment-settings). Commands on the host are not limited. Other instances need no action.
