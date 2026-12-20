---
"@openmapx/extension-contracts": patch
---

Correct the `envFile` type documentation for built-in services. Declare individual deployment settings in `environment` and keep the operator's complete `.env` file out of containers. Community services still cannot use `envFile`.
