import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema.js";
import { account, savedList, shareLink, user } from "../db/schema.js";
import {
  listSnapshotFrom,
  SHARE_SNAPSHOT_VERSION,
  validateRouteShare,
} from "../services/share-links.js";
import { collectOpenMapxDataSnapshot, streamDrizzleRows } from "./openmapx-collectors.js";

const enabled = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1";
const connection = enabled ? postgres(process.env.DATABASE_URL as string, { max: 2 }) : null;
const database = connection ? drizzle(connection, { schema }) : null;

async function consume(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

afterAll(async () => {
  await connection?.end();
});

describe.skipIf(!enabled)("primary OpenMapX streaming snapshot", () => {
  it("pages real projections into replayable encrypted members with decoded field names", async () => {
    if (!database) throw new Error("database fixture is unavailable");
    const suffix = randomUUID();
    const cleanup: Array<() => Promise<void> | void> = [];
    const subjectId = `primary-stream-${suffix}`;
    const foreignId = `primary-foreign-${suffix}`;
    // Saved list ids are UUIDs; these sort by index within this run.
    const listId = (index: number) => `${suffix.slice(0, 24)}${index.toString().padStart(12, "0")}`;
    const cutoffAt = new Date("2026-01-01T00:00:00.000Z");
    const before = new Date("2025-01-01T00:00:00.000Z");
    const after = new Date("2027-01-01T00:00:00.000Z");
    await database.insert(user).values([
      {
        id: subjectId,
        name: "Streaming Subject",
        email: `stream-${suffix}@example.test`,
        emailVerified: true,
        createdAt: before,
        updatedAt: before,
      },
      {
        id: foreignId,
        name: "Foreign Subject",
        email: `foreign-${suffix}@example.test`,
        createdAt: before,
        updatedAt: before,
      },
    ]);
    try {
      await database.insert(account).values([
        {
          id: `account-${suffix}`,
          accountId: `subject-${suffix}`,
          providerId: "credential",
          userId: subjectId,
          accessToken: "FORBIDDEN-PRIMARY-ACCESS-TOKEN",
          createdAt: before,
          updatedAt: before,
        },
        {
          id: `late-account-${suffix}`,
          accountId: `late-${suffix}`,
          providerId: "credential",
          userId: subjectId,
          createdAt: after,
          updatedAt: after,
        },
      ]);
      await database.insert(savedList).values([
        ...Array.from({ length: 300 }, (_, index) => ({
          id: listId(index),
          userId: subjectId,
          name: `List ${index.toString().padStart(4, "0")} ${suffix}`,
          createdAt: before,
          updatedAt: before,
        })),
        {
          id: listId(900_000),
          userId: subjectId,
          name: `Late ${suffix}`,
          createdAt: after,
          updatedAt: after,
        },
        {
          id: listId(900_001),
          userId: foreignId,
          name: `Foreign ${suffix}`,
          createdAt: before,
          updatedAt: before,
        },
      ]);

      const decodedProjection = [];
      for await (const row of streamDrizzleRows(
        database
          .select({
            identity: { subjectId: user.id },
            createdAt: user.createdAt,
            emailVerified: user.emailVerified,
            hasEmail: sql<boolean>`(${user.email} is not null)`,
          })
          .from(user)
          .where(eq(user.id, subjectId)) as never,
        database as never,
      ))
        decodedProjection.push(row);
      expect(decodedProjection).toEqual([
        {
          identity: { subjectId },
          createdAt: before,
          emailVerified: true,
          hasEmail: true,
        },
      ]);

      const snapshot = await collectOpenMapxDataSnapshot({
        userId: subjectId,
        cutoffAt,
        database: database as never,
        offlinePrincipalKey: Buffer.alloc(32, 7),
      });
      cleanup.push(() => snapshot.disposeSources?.());
      const savedPart = snapshot.parts.find((part) => part.registrationId === "saved-lists");
      const accountPart = snapshot.parts.find((part) => part.registrationId === "auth-accounts");
      expect(savedPart).toMatchObject({ recordCount: 300, outcome: "included", records: [] });
      expect(accountPart).toMatchObject({ recordCount: 1, outcome: "included", records: [] });

      const entries = snapshot.entries;
      const articleAccount = entries.find((entry) => entry.logicalId === "account");
      const authentication = entries.find((entry) => entry.logicalId === "authentication");
      const articleSaved = entries.find((entry) => entry.logicalId === "saved-content");
      const portableLists = entries.find((entry) => entry.logicalId === "portable-lists");
      if (!articleAccount || !authentication || !articleSaved || !portableLists)
        throw new Error("primary stream entry is missing");
      expect(articleAccount?.recordCount).toBe(1);
      expect(authentication?.recordCount).toBe(1);
      expect(articleSaved?.recordCount).toBe(300);
      expect(portableLists?.recordCount).toBe(300);

      const profile = JSON.parse(
        (await consume(articleAccount.source as AsyncIterable<Uint8Array>)).toString(),
      ) as Array<Record<string, unknown>>;
      expect(profile[0]).toMatchObject({
        registrationId: "account-profile",
        emailVerified: true,
        createdAt: before.toISOString(),
      });
      const authBytes = await consume(authentication.source as AsyncIterable<Uint8Array>);
      const auth = JSON.parse(authBytes.toString()) as Array<Record<string, unknown>>;
      expect(auth.find((row) => row.registrationId === "auth-accounts")).toMatchObject({
        hasAccessToken: true,
        createdAt: before.toISOString(),
      });
      expect(auth.find((row) => row.registrationId === "auth-accounts")).not.toHaveProperty(
        "issuer",
      );
      expect(authBytes.toString()).not.toContain("FORBIDDEN-PRIMARY-ACCESS-TOKEN");
      expect(authentication).toMatchObject({
        bytes: authBytes.byteLength,
        sha256: createHash("sha256").update(authBytes).digest("hex"),
        schemaId: "export-record-1",
      });

      const savedLines = (await consume(articleSaved.source as AsyncIterable<Uint8Array>))
        .toString()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(savedLines).toHaveLength(300);
      expect(savedLines[0]).toMatchObject({
        registrationId: "saved-lists",
        sourceId: listId(0),
      });
      expect(savedLines.at(-1)).toMatchObject({ sourceId: listId(299) });

      await snapshot.disposeSources?.();
      await expect(consume(articleSaved.source as AsyncIterable<Uint8Array>)).rejects.toMatchObject(
        { code: "ENOENT" },
      );

      const withoutProfile = await collectOpenMapxDataSnapshot({
        userId: subjectId,
        cutoffAt,
        database: database as never,
        offlinePrincipalKey: Buffer.alloc(32, 7),
        excludedRegistrationIds: new Set(["account-profile"]),
      });
      cleanup.push(() => withoutProfile.disposeSources?.());
      const withoutProfileEntries = withoutProfile.entries;
      expect(withoutProfileEntries.some((entry) => entry.logicalId === "account")).toBe(false);
      expect(withoutProfileEntries.some((entry) => entry.logicalId === "authentication")).toBe(
        true,
      );
      expect(withoutProfileEntries.some((entry) => entry.logicalId === "saved-content")).toBe(true);
      await withoutProfile.disposeSources?.();

      const withoutSaved = await collectOpenMapxDataSnapshot({
        userId: subjectId,
        cutoffAt,
        database: database as never,
        offlinePrincipalKey: Buffer.alloc(32, 7),
        excludedRegistrationIds: new Set(["saved-lists"]),
      });
      cleanup.push(() => withoutSaved.disposeSources?.());
      const withoutSavedEntries = withoutSaved.entries;
      expect(withoutSavedEntries.some((entry) => entry.logicalId === "saved-content")).toBe(false);
      expect(withoutSavedEntries.some((entry) => entry.logicalId === "portable-lists")).toBe(false);
      await withoutSaved.disposeSources?.();

      const spoolParent = await mkdtemp(join(tmpdir(), "openmapx-primary-limit-test-"));
      cleanup.push(() => rm(spoolParent, { recursive: true, force: true }));
      await expect(
        collectOpenMapxDataSnapshot({
          userId: subjectId,
          cutoffAt,
          database: database as never,
          offlinePrincipalKey: Buffer.alloc(32, 7),
          streamingLimits: { parentDirectory: spoolParent, maxRecords: 10 },
        }),
      ).rejects.toThrow("record limit");
      expect(await readdir(spoolParent)).toEqual([]);
    } finally {
      try {
        await Promise.all(cleanup.map((dispose) => dispose()));
      } finally {
        await database.delete(user).where(inArray(user.id, [subjectId, foreignId]));
      }
    }
  }, 30_000);

  it("exports a shared list of the largest size", async () => {
    if (!database) throw new Error("database fixture is unavailable");
    const suffix = randomUUID();
    const userId = `share-export-${suffix}`;
    const before = new Date("2025-01-01T00:00:00.000Z");
    const links = { list: randomUUID(), live: randomUUID(), route: randomUUID() };
    await database.insert(user).values({
      id: userId,
      name: "Sharing Subject",
      email: `share-${suffix}@example.test`,
      createdAt: before,
      updatedAt: before,
    });
    try {
      const base = { userId, createdAt: before, updatedAt: before };
      await database.insert(shareLink).values([
        {
          ...base,
          id: links.list,
          tokenHash: `list-${suffix}`,
          targetType: "list",
          targetId: randomUUID(),
          mode: "snapshot",
          label: "Everything",
          snapshotVersion: SHARE_SNAPSHOT_VERSION,
          snapshot: listSnapshotFrom(
            { name: "Everything", icon: null },
            Array.from({ length: 1000 }, (_, index) => ({
              name: `Place ${index + 1}`,
              address: "a".repeat(500),
              lat: 52,
              lng: 13,
              note: "left out",
              placeId: null,
            })),
          ),
        },
        {
          ...base,
          id: links.live,
          tokenHash: `live-${suffix}`,
          targetType: "list",
          targetId: randomUUID(),
          mode: "live",
          label: "Live",
        },
        {
          ...base,
          id: links.route,
          tokenHash: `route-${suffix}`,
          targetType: "route",
          mode: "snapshot",
          label: "Route",
          snapshotVersion: SHARE_SNAPSHOT_VERSION,
          snapshot: validateRouteShare({
            version: 2,
            mode: "cycling",
            waypoints: [
              { lat: 52, lng: 13 },
              { lat: 53, lng: 14 },
            ],
          }),
        },
      ]);
      const collected = await collectOpenMapxDataSnapshot({
        userId,
        cutoffAt: new Date("2026-01-01T00:00:00.000Z"),
        database: database as never,
        offlinePrincipalKey: Buffer.alloc(32, 7),
      });
      try {
        const member = async (logicalId: string) => {
          const entry = collected.entries.find((one) => one.logicalId === logicalId);
          if (!entry) throw new Error(`${logicalId} is missing`);
          return (await consume(entry.source as AsyncIterable<Uint8Array>)).toString();
        };
        const access = (await member("sharing"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const portable = JSON.parse(await member("preferences")) as Record<string, unknown>[];
        for (const [records, idField] of [
          [access, "sourceId"],
          [portable, "id"],
        ] as const) {
          expect(records).toHaveLength(1003);
          const link = (id: string) => records.find((record) => record[idField] === id);
          expect(link(links.list)?.snapshot).toEqual({
            name: "Everything",
            icon: null,
            placeCount: 1000,
          });
          expect(link(links.live)?.snapshot).toBeNull();
          expect(link(links.route)?.snapshot).toMatchObject({ mode: "cycling" });
          const places = records.filter((record) => record.shareLinkId === links.list);
          expect(places.map((place) => place.position)).toEqual(
            Array.from({ length: 1000 }, (_, index) => index + 1),
          );
          expect(places.at(-1)).toMatchObject({ name: "Place 1000", address: "a".repeat(500) });
        }
      } finally {
        await collected.disposeSources?.();
      }
    } finally {
      await database.delete(user).where(eq(user.id, userId));
    }
  }, 30_000);
});
