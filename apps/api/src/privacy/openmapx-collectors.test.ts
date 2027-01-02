import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
  listSnapshotFrom,
  SHARE_SNAPSHOT_VERSION,
  validateRouteShare,
} from "../services/share-links.js";
import { SUBJECT_DATA_CATALOGUE } from "./catalogue.js";
import { streamDrizzleRows, streamOpenMapxRegistrationRecords } from "./openmapx-collectors.js";

vi.mock("../integration-host", () => ({
  getAllIntegrations: () => [{ enabled: true, manifest: { dataSources: [{ sourceId: "osm" }] } }],
}));

// A collector registration of the OpenMapX database that no projection reads.
vi.mock("./catalogue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./catalogue.js")>();
  return {
    ...actual,
    getSubjectDataRegistration: (id: string) =>
      id === "unprojected-records"
        ? { ...actual.getSubjectDataRegistration("saved-lists"), id }
        : actual.getSubjectDataRegistration(id),
  };
});

describe("OpenMapX subject collectors", () => {
  const projectionReached = new Error("projection reached the database");
  // Every property of this database stands for a projection's first query.
  const database = new Proxy(
    {},
    {
      get: () => {
        throw projectionReached;
      },
    },
  ) as never;

  it.each(
    SUBJECT_DATA_CATALOGUE.filter(
      (registration) =>
        registration.source === "openmapx-db" && registration.strategy === "collector",
    ).map((registration) => registration.id),
  )("has a projection for the catalogue registration %s", async (registrationId) => {
    const read = async () => {
      for await (const _record of streamOpenMapxRegistrationRecords(registrationId, {
        userId: "u1",
        cutoffAt: new Date("2024-01-01T00:00:00Z"),
        database,
        offlinePrincipalKey: Buffer.alloc(32, 1),
        requestId: "request-1",
      }));
    };
    await read().catch((error: unknown) => {
      if (error !== projectionReached) throw error;
    });
  });

  it.each([undefined, "current"])(
    "includes assisted cases in the subject export (request %s)",
    async (requestId) => {
      const where = (filter: SQL) => {
        const query = new PgDialect().sqlToQuery(filter);
        expect(query.sql).toContain('"preservation_user_id" = $2');
        expect(query.params.slice(0, 2)).toEqual(["u1", "u1"]);
        throw projectionReached;
      };
      const records = streamOpenMapxRegistrationRecords("privacy-case-records", {
        database: { select: () => ({ from: () => ({ where }) }) } as never,
        userId: "u1",
        cutoffAt: new Date(),
        requestId,
      });
      await expect(records.next()).rejects.toBe(projectionReached);
    },
  );

  it("exports minted list and route snapshots by version without exposing target IDs", async () => {
    const place = { name: "Harbour", address: "Port", lat: 52, lng: 13, note: "Meet here" };
    const list = listSnapshotFrom({ name: "Day trip", icon: null }, [
      {
        ...place,
        placeId: "osm:node/123",
        fieldContributors: { name: [{ sourceId: "osm", name: "OpenStreetMap" }], address: [] },
      },
    ]);
    const route = validateRouteShare({
      version: 2,
      mode: "cycling",
      waypoints: [
        { lat: 52, lng: 13, label: "Start" },
        { lat: 53, lng: 14 },
      ],
      bikeSpeedKmh: 18,
      avoidFerries: true,
      schedules: [{ departAfter: "2026-03-01T10:00" }, null],
    });
    expect(list).not.toBeNull();
    expect(route).not.toBeNull();
    const rows = [
      {
        id: "list-share",
        targetType: "list",
        targetId: "foreign-list",
        snapshotVersion: SHARE_SNAPSHOT_VERSION,
        snapshot: list,
      },
      {
        targetType: "route",
        targetId: null,
        snapshotVersion: SHARE_SNAPSHOT_VERSION,
        snapshot: route,
      },
      { targetType: "list", targetId: null, snapshotVersion: 99, snapshot: list },
    ];
    const select = vi.fn(() => ({ from: () => ({ where: () => ({ orderBy: () => rows }) }) }));
    const records = [];
    for await (const record of streamOpenMapxRegistrationRecords("share-links", {
      database: { select } as never,
      userId: "u1",
      cutoffAt: new Date(),
    }))
      records.push(record.data);
    const [first, sharedPlace, ...others] = records;
    expect(first?.snapshot).toEqual({ name: "Day trip", icon: null, placeCount: 1 });
    expect(sharedPlace).toEqual({ shareLinkId: "list-share", position: 1, ...list?.places[0] });
    // The route comes last, because routes are looked up together.
    expect(others.map((row) => row.snapshot)).toEqual([
      null,
      {
        ...route,
        waypoints: [
          { lat: 52, lng: 13 },
          { lat: 53, lng: 14 },
        ],
      },
    ]);
    expect(JSON.stringify(records)).not.toMatch(/Meet here|Start/);
    expect(JSON.stringify(records)).not.toContain("foreign-");
    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({ snapshotVersion: expect.anything() }),
    );
    expect(select).not.toHaveBeenCalledWith(
      expect.objectContaining({ tokenHash: expect.anything() }),
    );
  });

  it("refuses a registration of its database that no projection reads", async () => {
    const read = async () => {
      for await (const _record of streamOpenMapxRegistrationRecords("unprojected-records", {
        userId: "u1",
        cutoffAt: new Date("2024-01-01T00:00:00Z"),
        database,
      }));
    };
    await expect(read()).rejects.toThrow(
      "No OpenMapX collector projection for registration unprojected-records",
    );
  });

  it("reads database projections through bounded cursor pages and closes on cancellation", async () => {
    let closed = false;
    const cursor = (async function* () {
      try {
        yield [{ id: "a" }];
        yield [{ id: "b" }];
      } finally {
        closed = true;
      }
    })();
    const rows = streamDrizzleRows(
      {
        toSQL: () => ({ sql: "select id from test", params: [] }),
        _prepare: () => ({
          client: {
            unsafe: () => ({
              values: () => ({
                cursor: () =>
                  (async function* () {
                    try {
                      yield [["a"]];
                      yield [["b"]];
                    } finally {
                      closed = true;
                    }
                  })(),
              }),
            }),
          },
          queryString: "select id from test",
          params: [],
          fields: [
            {
              path: ["id"],
              field: { sql: { decoder: { mapFromDriverValue: (value: unknown) => value } } },
            },
          ],
        }),
      } as never,
      {
        session: { client: { unsafe: () => ({ cursor: () => cursor }) } },
      } as never,
    );
    for await (const row of rows) {
      expect(row).toEqual({ id: "a" });
      break;
    }
    expect(closed).toBe(true);
  });

  it("projects profile and account-state fields without credential material", async () => {
    let selectedFields: string[] = [];

    const records = [];
    for await (const record of streamOpenMapxRegistrationRecords("account-profile", {
      userId: "u1",
      cutoffAt: new Date("2024-01-01T00:00:00Z"),
      database: {
        select: (fields: Record<string, unknown>) => {
          selectedFields = Object.keys(fields).sort();
          return {
            from: () => ({
              where: () => ({
                orderBy: async () => [
                  {
                    id: "u1",
                    name: "Ada",
                    email: "ada@example.test",
                    emailVerified: true,
                    image: null,
                    createdAt: new Date("2020-01-01"),
                    updatedAt: new Date("2023-01-01"),
                    role: "admin",
                  },
                ],
              }),
            }),
          };
        },
      } as never,
    }))
      records.push(record);
    expect(selectedFields).toEqual([
      "banExpires",
      "banReason",
      "banned",
      "createdAt",
      "email",
      "emailVerified",
      "id",
      "image",
      "name",
      "normalizedEmail",
      "role",
      "twoFactorEnabled",
      "updatedAt",
    ]);
    expect(records[0]?.data).toEqual(
      expect.objectContaining({ id: "u1", email: "ada@example.test" }),
    );
    expect(records[0]?.data).toHaveProperty("role", "admin");
  });
});
