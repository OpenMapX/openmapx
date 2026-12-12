---
impacts: [operator-action]
---

## What changes

Transitland and TfL now check the shared upstream store before every keyed API request, including health checks and additional result pages. Requests stop when admission is unavailable. Transitland can now look up routes serving a stop and TfL can supply an ordered stop sequence.

## Who is affected

Operators who enable either provider, particularly installations without Valkey and Transitland accounts shared with other applications.

## Required action

Before enabling either provider, check that the API can reach its shared upstream store. For Transitland, confirm that your plan permits your intended use and set the request budget to an allowance your account can spare. The default is 5,000 requests per 31 days. The window begins at the first admitted request. Billing dates and usage outside OpenMapX may differ. No database changes are required.
