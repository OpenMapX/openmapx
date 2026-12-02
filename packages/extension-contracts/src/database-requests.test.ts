import { describe, expect, it } from "vitest";
import {
  databaseRequestProblems,
  MAX_DATABASE_ROLE_SCHEMAS,
  MAX_DATABASE_ROLE_SEARCH_PATH,
  planDatabaseRoles,
} from "./database-requests";
import { checkManifestSandbox } from "./service-policy";
import type { ServiceManifest } from "./service-types";

function manifest(
  id: string,
  roles: Array<{ name: string; privileges: string[]; connectionKey?: string }>,
): ServiceManifest {
  return {
    id,
    name: id,
    version: "1.0.0",
    platform: "1.0",
    quality: "community",
    container: {
      image: `ghcr.io/example/${id}`,
      tag: "1.0.0",
      digest: `sha256:${"a".repeat(64)}`,
      memory: "256m",
    },
    requests: { platformServices: ["postgis"], database: { roles } },
  };
}

describe("database requests", () => {
  it("plans the two OpenConditions roles", () => {
    const { roles, problems } = planDatabaseRoles([
      manifest("openconditions-ingest", [
        { name: "openconditions_ingest", privileges: ["create-schema:conditions"] },
      ]),
      manifest("openconditions-contributions-api", [
        { name: "openconditions_contributions", privileges: ["use-schema:conditions"] },
      ]),
      manifest("openconditions-ingest-heavy", [
        { name: "openconditions_ingest", privileges: ["create-schema:conditions"] },
      ]),
    ]);
    expect(problems).toEqual([]);
    expect(roles).toEqual([
      {
        name: "openconditions_contributions",
        createSchemas: [],
        searchPath: ["conditions", "extensions"],
        serviceIds: ["openconditions-contributions-api"],
      },
      {
        name: "openconditions_ingest",
        createSchemas: ["conditions"],
        searchPath: ["conditions", "extensions"],
        serviceIds: ["openconditions-ingest", "openconditions-ingest-heavy"],
      },
    ]);
  });

  it.each(["public", "ext_demo", "pg_x", "openmapx_x", "ambient_places__staging"])(
    "refuses the reserved create-schema target %s",
    (schema) => {
      const raw = manifest("demo", [{ name: "demo_w", privileges: [`create-schema:${schema}`] }]);
      expect(databaseRequestProblems(raw)).toEqual([
        `requests.database: schema "${schema}" is reserved`,
      ]);
    },
  );

  it("refuses a use-schema target nobody creates", () => {
    expect(
      planDatabaseRoles([manifest("demo", [{ name: "demo_w", privileges: ["use-schema:other"] }])])
        .problems,
    ).toEqual([
      'database role "demo_w" uses schema "other", which no role of this extension creates',
    ]);
  });

  it("refuses one role declared with different privileges", () => {
    expect(
      planDatabaseRoles([
        manifest("a", [{ name: "demo_w", privileges: ["create-schema:demo"] }]),
        manifest("b", [{ name: "demo_w", privileges: [] }]),
      ]).problems,
    ).toEqual(['database role "demo_w" is declared with different privileges by "a" and "b"']);
  });

  it("accepts one role declared by several services with their own connection keys", () => {
    const { problems, roles } = planDatabaseRoles([
      manifest("a", [{ name: "demo_w", privileges: ["create-schema:demo"] }]),
      manifest("b", [
        { name: "demo_w", privileges: ["create-schema:demo"], connectionKey: "WRITER_URL" },
      ]),
    ]);
    expect(problems).toEqual([]);
    expect(roles.map((role) => role.serviceIds)).toEqual([["a", "b"]]);
  });

  it("refuses a schema that two roles create", () => {
    expect(
      planDatabaseRoles([
        manifest("a", [
          { name: "demo_a", privileges: ["create-schema:demo"] },
          { name: "demo_b", privileges: ["create-schema:demo"] },
        ]),
      ]).problems,
    ).toEqual(['database schema "demo" is created by database roles "demo_a" and "demo_b"']);
  });

  it("refuses more than eight roles in one extension", () => {
    const roles = Array.from({ length: 9 }, (_, index) => ({
      name: `demo_role_${index}`,
      privileges: [],
    }));
    expect(
      planDatabaseRoles([manifest("a", roles.slice(0, 5)), manifest("b", roles.slice(5))]).problems,
    ).toEqual(["an extension may request at most 8 database roles; this one requests 9"]);
  });

  it("refuses a role that would create more schemas than it can be provisioned with", () => {
    const eight = Array.from({ length: 8 }, (_, index) => `create-schema:demo_${index}`);
    expect(
      databaseRequestProblems(manifest("demo", [{ name: "demo_w", privileges: eight }])),
    ).toEqual([]);
    const nine = [...eight, "create-schema:demo_8"];
    expect(
      databaseRequestProblems(manifest("demo", [{ name: "demo_w", privileges: nine }])),
    ).toEqual([
      `requests.database: database role "demo_w" may create at most ${MAX_DATABASE_ROLE_SCHEMAS} schemas; it requests 9`,
    ]);
    expect(MAX_DATABASE_ROLE_SCHEMAS).toBe(8);
  });

  it("refuses a role whose search path would be longer than it can be provisioned with", () => {
    const creators = [0, 1].map((group) => ({
      name: `demo_c${group}`,
      privileges: Array.from({ length: 8 }, (_, index) => `create-schema:demo_${group}_${index}`),
    }));
    const user = {
      name: "demo_u",
      privileges: [
        ...Array.from({ length: 8 }, (_, index) => `create-schema:demo_u_${index}`),
        ...Array.from({ length: 8 }, (_, index) => `use-schema:demo_0_${index}`),
      ],
    };
    expect(databaseRequestProblems(manifest("demo", [...creators, user]))).toEqual([
      `requests.database: database role "demo_u" may have at most ${MAX_DATABASE_ROLE_SEARCH_PATH} schemas on its search path; it would have 17`,
    ]);
    expect(MAX_DATABASE_ROLE_SEARCH_PATH).toBe(16);
  });

  it("orders the search path by created schemas, used schemas, then extensions, without repeats", () => {
    const { roles } = planDatabaseRoles([
      manifest("a", [
        {
          name: "demo_w",
          privileges: [
            "use-schema:extensions",
            "create-schema:demo",
            "use-schema:shared",
            "create-schema:demo_staging",
          ],
        },
        { name: "demo_s", privileges: ["create-schema:shared"] },
      ]),
    ]);
    expect(roles.find((role) => role.name === "demo_w")).toEqual({
      name: "demo_w",
      createSchemas: ["demo", "demo_staging"],
      searchPath: ["demo", "demo_staging", "shared", "extensions"],
      serviceIds: ["a"],
    });
  });

  it.each(["user", "between", "authorization", "table"])(
    "refuses the PostgreSQL keyword %s as a schema to create",
    (schema) => {
      const raw = manifest("demo", [{ name: "demo_w", privileges: [`create-schema:${schema}`] }]);
      expect(databaseRequestProblems(raw)).toEqual([
        `requests.database: schema "${schema}" is a PostgreSQL keyword, which needs quoting`,
      ]);
    },
  );

  it("accepts an unreserved keyword such as abort, which needs no quoting", () => {
    const raw = manifest("demo", [{ name: "demo_w", privileges: ["create-schema:abort"] }]);
    expect(databaseRequestProblems(raw)).toEqual([]);
  });

  // PostgreSQL refuses the role name none even quoted; the others work only quoted.
  it.each(["none", "user", "current_role", "between", "authorization"])(
    "refuses the PostgreSQL keyword %s as a role name",
    (name) => {
      const raw = manifest("demo", [{ name, privileges: ["create-schema:demo"] }]);
      expect(databaseRequestProblems(raw)).toEqual([
        `requests.database: role "${name}" is a PostgreSQL keyword, which needs quoting`,
      ]);
      expect(
        planDatabaseRoles([
          raw,
          manifest("demo-two", [{ name, privileges: ["create-schema:demo"] }]),
        ]).problems,
      ).toEqual([`database role "${name}" is a PostgreSQL keyword, which needs quoting`]);
    },
  );

  it("accepts an unreserved keyword such as abort as a role name", () => {
    const raw = manifest("demo", [{ name: "abort", privileges: ["create-schema:demo"] }]);
    expect(databaseRequestProblems(raw)).toEqual([]);
    expect(planDatabaseRoles([raw]).problems).toEqual([]);
  });

  it("refuses a database role without the network that reaches the database", () => {
    const raw = manifest("demo", [{ name: "demo_w", privileges: ["create-schema:demo"] }]);
    const message =
      'requests.database: a service with a database role must also request the platform service "postgis" in requests.platformServices; without that network its connection string cannot reach the database';
    expect(
      databaseRequestProblems({ ...raw, requests: { database: raw.requests?.database } }),
    ).toEqual([message]);
    expect(
      databaseRequestProblems({
        ...raw,
        requests: { platformServices: ["overpass"], database: raw.requests?.database },
      }),
    ).toEqual([message]);
    expect(databaseRequestProblems(raw)).toEqual([]);
    expect(
      checkManifestSandbox(
        { ...raw, requests: { database: raw.requests?.database } },
        { firstParty: false },
      ),
    ).toContain(message);
  });

  it("is part of the community sandbox check and not of the first-party one", () => {
    const raw = manifest("demo", [{ name: "demo_w", privileges: ["create-schema:public"] }]);
    expect(checkManifestSandbox(raw, { firstParty: false })).toContain(
      'requests.database: schema "public" is reserved',
    );
  });
});
