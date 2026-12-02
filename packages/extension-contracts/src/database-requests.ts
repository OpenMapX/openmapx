import { DATABASE_PRIVILEGE_PATTERN, isReservedDatabaseName } from "./grants";
import type { ServiceManifest } from "./service-types";

/** The platform's schemas a role may name with `use-schema`; PostGIS lives in `extensions`. */
export const USABLE_PLATFORM_SCHEMAS = ["extensions"] as const;

/** The most database roles one extension may request, over all its services. */
const MAX_ROLES_PER_EXTENSION = 8;

/**
 * The most schemas one role may create. The agent's state file and the
 * provisioning result hold at most this many, so a larger request would pass
 * the review and fail at install.
 */
export const MAX_DATABASE_ROLE_SCHEMAS = 8;

/** The most schemas on one role's search path, `extensions` included. */
export const MAX_DATABASE_ROLE_SEARCH_PATH = 16;

/**
 * Every keyword PostgreSQL 18 (the platform's PostGIS image) does not list as
 * unreserved: the categories R, T and C of `pg_get_keywords()`, which are also
 * the words `quote_ident` quotes. Such a schema name only works quoted, and the
 * guard compares schema names unquoted, so a role could never create it. A
 * role name only works quoted too, and PostgreSQL refuses some of them, such
 * as `none`, even quoted. The PostGIS role helper keeps a copy.
 */
export const QUOTED_POSTGRESQL_KEYWORDS: ReadonlySet<string> = new Set([
  // Reserved (R).
  "all",
  "analyse",
  "analyze",
  "and",
  "any",
  "array",
  "as",
  "asc",
  "asymmetric",
  "both",
  "case",
  "cast",
  "check",
  "collate",
  "column",
  "constraint",
  "create",
  "current_catalog",
  "current_date",
  "current_role",
  "current_time",
  "current_timestamp",
  "current_user",
  "default",
  "deferrable",
  "desc",
  "distinct",
  "do",
  "else",
  "end",
  "except",
  "false",
  "fetch",
  "for",
  "foreign",
  "from",
  "grant",
  "group",
  "having",
  "in",
  "initially",
  "intersect",
  "into",
  "lateral",
  "leading",
  "limit",
  "localtime",
  "localtimestamp",
  "not",
  "null",
  "offset",
  "on",
  "only",
  "or",
  "order",
  "placing",
  "primary",
  "references",
  "returning",
  "select",
  "session_user",
  "some",
  "symmetric",
  "system_user",
  "table",
  "then",
  "to",
  "trailing",
  "true",
  "union",
  "unique",
  "user",
  "using",
  "variadic",
  "when",
  "where",
  "window",
  "with",
  // Reserved, but allowed as a function or type name (T).
  "authorization",
  "binary",
  "collation",
  "concurrently",
  "cross",
  "current_schema",
  "freeze",
  "full",
  "ilike",
  "inner",
  "is",
  "isnull",
  "join",
  "left",
  "like",
  "natural",
  "notnull",
  "outer",
  "overlaps",
  "right",
  "similar",
  "tablesample",
  "verbose",
  // Unreserved, but not allowed as a function or type name (C).
  "between",
  "bigint",
  "bit",
  "boolean",
  "char",
  "character",
  "coalesce",
  "dec",
  "decimal",
  "exists",
  "extract",
  "float",
  "greatest",
  "grouping",
  "inout",
  "int",
  "integer",
  "interval",
  "json",
  "json_array",
  "json_arrayagg",
  "json_exists",
  "json_object",
  "json_objectagg",
  "json_query",
  "json_scalar",
  "json_serialize",
  "json_table",
  "json_value",
  "least",
  "merge_action",
  "national",
  "nchar",
  "none",
  "normalize",
  "nullif",
  "numeric",
  "out",
  "overlay",
  "position",
  "precision",
  "real",
  "row",
  "setof",
  "smallint",
  "substring",
  "time",
  "timestamp",
  "treat",
  "trim",
  "values",
  "varchar",
  "xmlattributes",
  "xmlconcat",
  "xmlelement",
  "xmlexists",
  "xmlforest",
  "xmlnamespaces",
  "xmlparse",
  "xmlpi",
  "xmlroot",
  "xmlserialize",
  "xmltable",
]);

/** One database role an extension's services request, as it is provisioned. */
export interface PlannedDatabaseRole {
  name: string;
  /** The schemas the role may create, in declaration order. */
  createSchemas: string[];
  /** Its created schemas, then the schemas it uses, then `extensions`. */
  searchPath: string[];
  /** The services that declare it, in the order given. */
  serviceIds: string[];
}

interface Privilege {
  kind: "create-schema" | "use-schema";
  schema: string;
}

function parsePrivileges(privileges: readonly string[]): Privilege[] {
  return privileges.flatMap((privilege) => {
    const match = DATABASE_PRIVILEGE_PATTERN.exec(privilege);
    return match ? [{ kind: match[1] as Privilege["kind"], schema: match[2] as string }] : [];
  });
}

function databaseRoles(manifest: ServiceManifest) {
  return manifest.requests?.database?.roles ?? [];
}

/** A role's created and used schemas, and the search path they give it. */
function roleSchemas(privileges: readonly string[]) {
  const parsed = parsePrivileges(privileges);
  const createSchemas = parsed
    .filter((privilege) => privilege.kind === "create-schema")
    .map((privilege) => privilege.schema);
  const usedSchemas = parsed
    .filter((privilege) => privilege.kind === "use-schema")
    .map((privilege) => privilege.schema);
  return {
    createSchemas: [...new Set(createSchemas)],
    usedSchemas,
    // Every search path ends in the platform's schemas, wherever a role names them.
    searchPath: [
      ...new Set([
        ...createSchemas,
        ...usedSchemas.filter(
          (schema) => !(USABLE_PLATFORM_SCHEMAS as readonly string[]).includes(schema),
        ),
        ...USABLE_PLATFORM_SCHEMAS,
      ]),
    ],
  };
}

/**
 * What one manifest's database request may not name, beyond its schema: a
 * role or a schema to create that only works quoted, a schema to create that
 * belongs to PostgreSQL or OpenMapX, or more schemas than a role can be
 * provisioned with.
 */
export function databaseRequestProblems(manifest: ServiceManifest): string[] {
  const problems = new Set<string>();
  const roles = databaseRoles(manifest);
  // The connection string names the database by its alias on the postgis
  // network, which only the platform-service grant joins.
  if (roles.length > 0 && !manifest.requests?.platformServices?.includes("postgis")) {
    problems.add(
      'requests.database: a service with a database role must also request the platform service "postgis" in requests.platformServices; without that network its connection string cannot reach the database',
    );
  }
  for (const role of roles) {
    if (QUOTED_POSTGRESQL_KEYWORDS.has(role.name)) {
      problems.add(
        `requests.database: role "${role.name}" is a PostgreSQL keyword, which needs quoting`,
      );
    }
    const { createSchemas, searchPath } = roleSchemas(role.privileges);
    if (createSchemas.length > MAX_DATABASE_ROLE_SCHEMAS) {
      problems.add(
        `requests.database: database role "${role.name}" may create at most ${MAX_DATABASE_ROLE_SCHEMAS} schemas; it requests ${createSchemas.length}`,
      );
    } else if (searchPath.length > MAX_DATABASE_ROLE_SEARCH_PATH) {
      problems.add(
        `requests.database: database role "${role.name}" may have at most ${MAX_DATABASE_ROLE_SEARCH_PATH} schemas on its search path; it would have ${searchPath.length}`,
      );
    }
    for (const { kind, schema } of parsePrivileges(role.privileges)) {
      if (kind !== "create-schema") continue;
      if (isReservedDatabaseName(schema)) {
        problems.add(`requests.database: schema "${schema}" is reserved`);
      } else if (QUOTED_POSTGRESQL_KEYWORDS.has(schema)) {
        problems.add(
          `requests.database: schema "${schema}" is a PostgreSQL keyword, which needs quoting`,
        );
      }
    }
  }
  return [...problems];
}

function samePrivileges(left: readonly string[], right: readonly string[]): boolean {
  const sorted = (list: readonly string[]) => [...list].sort().join("\n");
  return sorted(left) === sorted(right);
}

/**
 * The database roles of one extension's services, merged by name and sorted,
 * with what keeps them from being provisioned together.
 */
export function planDatabaseRoles(manifests: readonly ServiceManifest[]): {
  roles: PlannedDatabaseRole[];
  problems: string[];
} {
  const problems: string[] = [];
  const declared = new Map<string, { privileges: readonly string[]; serviceIds: string[] }>();
  for (const manifest of manifests) {
    for (const role of databaseRoles(manifest)) {
      const existing = declared.get(role.name);
      if (!existing && QUOTED_POSTGRESQL_KEYWORDS.has(role.name)) {
        problems.push(`database role "${role.name}" is a PostgreSQL keyword, which needs quoting`);
      }
      if (!existing) {
        declared.set(role.name, { privileges: role.privileges, serviceIds: [manifest.id] });
      } else if (!samePrivileges(existing.privileges, role.privileges)) {
        problems.push(
          `database role "${role.name}" is declared with different privileges by "${existing.serviceIds[0]}" and "${manifest.id}"`,
        );
      } else if (!existing.serviceIds.includes(manifest.id)) {
        existing.serviceIds.push(manifest.id);
      }
    }
  }
  if (declared.size > MAX_ROLES_PER_EXTENSION) {
    problems.push(
      `an extension may request at most ${MAX_ROLES_PER_EXTENSION} database roles; this one requests ${declared.size}`,
    );
  }

  const roles = [...declared.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, { privileges, serviceIds }]) => {
      const { createSchemas, usedSchemas, searchPath } = roleSchemas(privileges);
      return { name, createSchemas, searchPath, serviceIds, usedSchemas };
    });

  const creators = new Map<string, string>();
  for (const role of roles) {
    for (const schema of role.createSchemas) {
      const creator = creators.get(schema);
      if (creator) {
        problems.push(
          `database schema "${schema}" is created by database roles "${creator}" and "${role.name}"`,
        );
      } else {
        creators.set(schema, role.name);
      }
    }
  }
  for (const role of roles) {
    for (const schema of role.usedSchemas) {
      if ((USABLE_PLATFORM_SCHEMAS as readonly string[]).includes(schema) || creators.has(schema))
        continue;
      problems.push(
        `database role "${role.name}" uses schema "${schema}", which no role of this extension creates`,
      );
    }
  }
  return { roles: roles.map(({ usedSchemas: _used, ...role }) => role), problems };
}
