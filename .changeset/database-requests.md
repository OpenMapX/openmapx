---
"@openmapx/extension-contracts": minor
"@openmapx/extension-cli": minor
---

`@openmapx/extension-contracts/service` exports `planDatabaseRoles`,
`databaseRequestProblems`, `PlannedDatabaseRole` and `USABLE_PLATFORM_SCHEMAS`.
`planDatabaseRoles` merges the database roles an extension's services request,
with each role's schemas and search path (its created schemas, the schemas it
uses, then `extensions`), and names what keeps them from being provisioned
together: more than 8 roles, one role with different privileges in two
services, a schema two roles create, or a `use-schema` target other than
`extensions` that no role of the extension creates.

A community service manifest is now refused when a `create-schema` privilege
names a reserved schema (`requests.database: schema "<schema>" is reserved`)
or a PostgreSQL keyword that only works quoted, such as `user`
(`requests.database: schema "<schema>" is a PostgreSQL keyword, which needs quoting`).
The same holds for a role name that is such a keyword, `none` among them
(`requests.database: role "<name>" is a PostgreSQL keyword, which needs quoting`),
and for a role that would create more than `MAX_DATABASE_ROLE_SCHEMAS` (8)
schemas or have more than `MAX_DATABASE_ROLE_SEARCH_PATH` (16) schemas on its
search path, `extensions` included
(`requests.database: database role "<name>" may create at most 8 schemas; it requests <n>`).
Both constants are exported from `@openmapx/extension-contracts/service`.
A manifest that requests a database role must also request the platform
service `postgis` in `requests.platformServices`, the network on which its
connection string resolves
(`requests.database: a service with a database role must also request the platform service "postgis" in requests.platformServices; …`).

To update: rename such a schema or role, for example `create-schema:public` to
a name of the extension's own, split a role that creates more than 8 schemas
into several, and add `"postgis"` to `requests.platformServices` of a service
that requests a database role.
