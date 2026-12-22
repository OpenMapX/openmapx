import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { releaseProvenance } from "../__fixtures__/release-provenance";
import {
  parseReleaseManifest,
  RELEASE_IMAGE_NAMES,
  type ReleaseManifest,
  releaseManifestDigest,
} from "../release-manifest";
import {
  type OrderedRelease,
  releaseLabel,
  releaseRefusal,
  releaseRelation,
} from "../release-order";

function imagesWith(digit: string): ReleaseManifest["images"] {
  return Object.fromEntries(
    RELEASE_IMAGE_NAMES.map((name) => [
      name,
      `ghcr.io/openmapx/${name}@sha256:${digit.repeat(64)}`,
    ]),
  ) as ReleaseManifest["images"];
}

const base: ReleaseManifest = {
  schemaVersion: 1,
  release: "main-build-1",
  images: imagesWith("a"),
  ...releaseProvenance("1234567890abcdef1234567890abcdef12345678"),
};

const other = imagesWith("b");
const later = "2026-09-05T13:00:00.000Z";

const rel = (over: Partial<ReleaseManifest>, digest = "a".repeat(64)): OrderedRelease => ({
  manifest: { ...base, ...over },
  manifestDigest: digest,
});

describe("releaseLabel", () => {
  it("uses product.version when present and falls back to the short sourceRevision", () => {
    expect(releaseLabel({ ...base, product: { version: "1.4.0-rc.2" } })).toBe("1.4.0-rc.2");
    expect(releaseLabel(base)).toBe("build 1234567890ab");
  });
});

describe("releaseRelation", () => {
  it.each([
    ["same digest", rel({}), rel({}), "same"],
    [
      "promotion",
      rel({ sourceSequence: 10 }),
      rel({ sourceSequence: 10, product: { version: "1.4.0" } }, "b".repeat(64)),
      "promoted",
    ],
    [
      "higher sequence",
      rel({ sourceSequence: 10 }),
      rel({ sourceSequence: 11, images: other }, "b".repeat(64)),
      "newer",
    ],
    [
      "rebuild, newer createdAt",
      rel({ sourceSequence: 10 }),
      rel({ sourceSequence: 10, images: other, createdAt: later }, "b".repeat(64)),
      "rebuild",
    ],
    [
      "rebuild, older createdAt",
      rel({ sourceSequence: 10, createdAt: later }),
      rel({ sourceSequence: 10, images: other }, "b".repeat(64)),
      "older",
    ],
    [
      "slower channel",
      rel({ sourceSequence: 12 }),
      rel({ sourceSequence: 11, images: other }, "b".repeat(64)),
      "older",
    ],
  ] as const)("%s", (_name, current, candidate, expected) => {
    expect(releaseRelation(current, candidate)).toBe(expected);
  });

  it("orders equal sourceSequence and createdAt with different images as older in both directions", () => {
    const first = rel({ sourceSequence: 10 }, "a".repeat(64));
    const second = rel({ sourceSequence: 10, images: other }, "b".repeat(64));
    expect(releaseRelation(first, second)).toBe("older");
    expect(releaseRelation(second, first)).toBe("older");
  });

  it("orders a candidate whose manifest has unknown fields", () => {
    const fixtureRaw = readFileSync(
      new URL("../__fixtures__/release-manifest-v1.json", import.meta.url),
      "utf8",
    );
    const currentManifest = parseReleaseManifest(fixtureRaw, "ghcr.io/openmapx");
    const parsedFixture = JSON.parse(fixtureRaw);
    const candidateRaw = JSON.stringify({
      ...parsedFixture,
      release: "v1.0.2",
      images: other,
      product: { ...parsedFixture.product, version: "1.0.2" },
      sourceSequence: currentManifest.sourceSequence + 1,
      upgradeFloor: { ...parsedFixture.upgradeFloor, minimumAgent: 3 },
      laterField: { added: true },
    });
    const candidateManifest = parseReleaseManifest(candidateRaw, "ghcr.io/openmapx");
    const current: OrderedRelease = {
      manifest: currentManifest,
      manifestDigest: releaseManifestDigest(currentManifest),
    };
    const candidate: OrderedRelease = {
      manifest: candidateManifest,
      manifestDigest: releaseManifestDigest(candidateManifest),
    };
    expect(releaseRelation(current, candidate)).toBe("newer");
  });
});

describe("releaseRefusal", () => {
  it("refuses an older candidate with the verbatim message", () => {
    expect(
      releaseRefusal({
        current: rel({ sourceSequence: 12, product: { version: "1.2.0" } }),
        candidate: rel(
          { sourceSequence: 11, images: other, product: { version: "1.1.0" } },
          "b".repeat(64),
        ),
        fingerprint: null,
      }),
    ).toEqual({
      code: "older",
      message:
        "1.1.0 is older than the running 1.2.0. To return to an older release, restore a backup taken on it.",
    });
  });

  it("refuses below the floor with the floor release named", () => {
    expect(
      releaseRefusal({
        current: rel({ sourceSequence: 10, product: { version: "1.0.0" } }),
        candidate: rel(
          {
            sourceSequence: 30,
            images: other,
            product: { version: "1.3.0" },
            upgradeFloor: { sourceSequence: 20, release: "v1.2.0", reason: "x" },
          },
          "b".repeat(64),
        ),
        fingerprint: null,
      }),
    ).toEqual({
      code: "below_floor",
      message: "1.3.0 cannot be applied to 1.0.0. Update to 1.2.0 first.",
    });
  });

  it("refuses a candidate whose floor cannot be read", () => {
    expect(
      releaseRefusal({
        current: rel({ sourceSequence: 10 }),
        candidate: rel(
          {
            sourceSequence: 30,
            images: other,
            upgradeFloor: { sourceSequence: "20", release: "v1.2.0", reason: "x" } as never,
          },
          "b".repeat(64),
        ),
        fingerprint: null,
      })?.code,
    ).toBe("below_floor");
  });

  it("falls back to 'a later release' when the floor release does not match a product version", () => {
    expect(
      releaseRefusal({
        current: rel({ sourceSequence: 10, product: { version: "1.0.0" } }),
        candidate: rel(
          {
            sourceSequence: 30,
            images: other,
            product: { version: "1.3.0" },
            upgradeFloor: { sourceSequence: 20, release: "bad", reason: "x" },
          },
          "b".repeat(64),
        ),
        fingerprint: null,
      }),
    ).toEqual({
      code: "below_floor",
      message: "1.3.0 cannot be applied to 1.0.0. Update to a later release first.",
    });
  });

  it("returns null early when the candidate is the same release even with an unreadable floor", () => {
    const current = rel({
      sourceSequence: 10,
      product: { version: "1.0.0" },
      upgradeFloor: { sourceSequence: "20", release: "v1.2.0", reason: "x" } as never,
    });
    expect(releaseRefusal({ current, candidate: current, fingerprint: null })).toBeNull();
  });

  it("does not let matching images cross from development to a named release", () => {
    const current = rel({ sourceSequence: 10 });
    expect(
      releaseRefusal({
        current,
        candidate: rel({ sourceSequence: 10, product: { version: "1.4.0" } }, "b".repeat(64)),
        fingerprint: null,
      }),
    ).toMatchObject({ code: "unsupported_origin" });
    expect(
      releaseRefusal({
        current,
        candidate: rel(
          {
            sourceSequence: 10,
            product: { version: "1.4.0" },
            upgradeFloor: { sourceSequence: "20", release: "v1.2.0", reason: "x" } as never,
          },
          "b".repeat(64),
        ),
        fingerprint: null,
      }),
    ).toMatchObject({ code: "unsupported_origin" });
  });

  it("refuses a typed digest older than the database", () => {
    const refusal = releaseRefusal({
      current: rel({
        sourceSequence: 10,
        databaseMigrationHead: { tag: "0002_newer", when: 200 },
      }),
      candidate: rel(
        {
          sourceSequence: 11,
          images: other,
          product: { version: "1.1.0" },
          databaseMigrationHead: { tag: "0001_x", when: 100 },
        },
        "b".repeat(64),
      ),
      fingerprint: {
        newestMigrationAt: 200,
        extensionMigrations: { count: 0, newestAppliedAt: null },
      },
    });
    expect(refusal).toEqual({
      code: "schema_older",
      message: "1.1.0 does not know this database's schema (0002_newer).",
    });
  });

  it("falls back to the recorded migration time in schema_older when no tag matches", () => {
    const refusal = releaseRefusal({
      current: rel({
        sourceSequence: 10,
        databaseMigrationHead: { tag: "0001_known", when: 1766000000000 },
      }),
      candidate: rel(
        {
          sourceSequence: 11,
          images: other,
          product: { version: "1.1.0" },
          databaseMigrationHead: { tag: "0001_known", when: 1766000000000 },
        },
        "b".repeat(64),
      ),
      fingerprint: {
        newestMigrationAt: 1767000000000,
        extensionMigrations: { count: 0, newestAppliedAt: null },
      },
    });
    expect(refusal).toEqual({
      code: "schema_older",
      message: "1.1.0 does not know this database's schema (1767000000000).",
    });
  });

  it("refuses a candidate without a helper interface the launcher speaks", () => {
    const refusal = releaseRefusal({
      current: rel({ sourceSequence: 10, product: { version: "1.0.0" } }),
      candidate: rel(
        {
          sourceSequence: 11,
          images: other,
          product: { version: "2.0.0" },
          upgradeFloor: { sourceSequence: 5, release: "v1.5.0", reason: "helper v2" },
        },
        "b".repeat(64),
      ),
      fingerprint: null,
      helperInterface: { candidate: [2], launcher: [1] },
    });
    expect(refusal).toEqual({
      code: "helper_interface",
      message: "2.0.0 cannot be applied by 1.0.0's updater. Update to 1.5.0 first.",
    });
  });

  it("returns null when all guards pass", () => {
    expect(
      releaseRefusal({
        current: rel({ sourceSequence: 10 }),
        candidate: rel(
          {
            sourceSequence: 11,
            images: other,
            databaseMigrationHead: { tag: "0002_next", when: 200 },
          },
          "b".repeat(64),
        ),
        fingerprint: {
          newestMigrationAt: 100,
          extensionMigrations: { count: 1, newestAppliedAt: 150 },
        },
        helperInterface: { candidate: [1, 2], launcher: [1] },
      }),
    ).toBeNull();
  });
});

describe("named release admission", () => {
  const one = "2027.1.0-beta.1",
    two = "2027.1.0-beta.2",
    three = "2027.1.0-beta.3";
  function named(version: string, prior: OrderedRelease[], upgradeOrigins: string[]) {
    const manifest = {
      ...base,
      release: `v${version}`,
      product: {
        version,
        upgradeOrigins,
        migrationLockSha256: "f".repeat(64),
        migrationCount: 2,
        upgradeHistory: prior.map(({ manifest, manifestDigest }) => ({
          version: manifest.product?.version,
          manifestSha256: manifestDigest,
          upgradeOrigins: manifest.product?.upgradeOrigins,
        })),
      },
    };
    return { manifest, manifestDigest: releaseManifestDigest(manifest) };
  }
  const first = named(one, [], []);
  const second = named(two, [first], [one]);
  const third = named(three, [first, second], [two]);
  const refuse = (current: OrderedRelease, candidate: OrderedRelease) =>
    releaseRefusal({ current, candidate, fingerprint: null });
  it("refuses an unqualified skip even with identical images and identifies the next hop", () => {
    expect(refuse(first, third)).toMatchObject({
      code: "unsupported_origin",
      message: expect.stringContaining(`OPENMAPX_RELEASE=v${two}`),
    });
    expect(
      refuse(first, named("2027.1.0-rc.2", [first, second, third], [three]))?.message,
    ).toContain(`OPENMAPX_RELEASE=v${two}`);
    expect(refuse(first, second)).toBeNull();
    expect(refuse(second, third)).toBeNull();
    expect(refuse(first, named(three, [first, second], [one, two]))).toBeNull();
  });
  it("refuses unknown digests and changing track via a producer digest", () => {
    expect(refuse({ ...first, manifestDigest: "a".repeat(64) }, second)?.code).toBe(
      "unsupported_origin",
    );
    expect(refuse(rel({}), second)?.code).toBe("unsupported_origin");
    expect(refuse(first, rel({}))?.code).toBe("unsupported_origin");
  });
});
