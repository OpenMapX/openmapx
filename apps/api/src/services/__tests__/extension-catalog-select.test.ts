import { describe, expect, it, vi } from "vitest";

vi.mock("../../db", () => ({ db: {} }));
vi.mock("../extension-policy", async () =>
  (await import("./support/in-memory-catalog-sources")).inMemoryExtensionPolicy(),
);

const { hasNewerVersion, prereleaseOptIns, selectCatalogEntries } = await import(
  "../extension-catalog-select"
);
const { extensionSettings } = await import("./support/in-memory-catalog-sources");

const stable = { id: "maps", name: "Maps", version: "1.2.0" };
const pre = { id: "maps", name: "Maps", version: "1.3.0-rc.1", prerelease: true };

describe("selectCatalogEntries", () => {
  it("hides pre-releases unless the administrator asked for that extension", () => {
    expect(selectCatalogEntries([stable, pre], new Set())).toEqual([
      { ...stable, prereleaseAvailable: true },
    ]);
    expect(selectCatalogEntries([pre], new Set())).toEqual([]);
  });

  it("offers the pre-release only while it is newer than the stable entry", () => {
    expect(selectCatalogEntries([stable, pre], new Set(["maps"]))).toEqual([
      { ...pre, prereleaseAvailable: true },
    ]);
    expect(
      selectCatalogEntries([{ ...stable, version: "1.3.0" }, pre], new Set(["maps"]))[0]?.version,
    ).toBe("1.3.0");
    expect(selectCatalogEntries([pre], new Set(["maps"]))).toEqual([
      { ...pre, prereleaseAvailable: true },
    ]);
  });

  it("does not let one extension's opt-in show another's pre-release", () => {
    expect(selectCatalogEntries([{ ...pre, id: "other" }], new Set(["maps"]))).toEqual([]);
  });

  it("keeps the stable entry when either version cannot be compared", () => {
    expect(
      selectCatalogEntries([stable, { ...pre, version: "next" }], new Set(["maps"]))[0]?.version,
    ).toBe("1.2.0");
    expect(
      selectCatalogEntries([{ ...stable, version: undefined }, pre], new Set(["maps"]))[0]
        ?.prerelease,
    ).toBeUndefined();
  });

  it("marks an extension without a pre-release entry as having none, in catalogue order", () => {
    expect(
      selectCatalogEntries(
        [{ id: "b", name: "B", version: "1.0.0" }, stable, pre],
        new Set(["maps"]),
      ).map((entry) => [entry.id, entry.version, entry.prereleaseAvailable]),
    ).toEqual([
      ["b", "1.0.0", false],
      ["maps", "1.3.0-rc.1", true],
    ]);
  });
});

describe("hasNewerVersion", () => {
  it.each([
    ["1.10.0", "1.9.0", true],
    ["1.9.0", "1.10.0", false],
    ["1.2.0", "1.2.0", false],
    ["1.2.0", "1.2.0-rc.1", true],
    ["1.2.0+build.5", "1.2.0", false],
    [undefined, "1.0.0", null],
    ["1.0", "1.0.0", null],
  ])("compares %s with installed %s as %s", (offered, installed, expected) => {
    expect(hasNewerVersion(offered, installed)).toBe(expected);
  });

  it.each([
    ["1.3.0-rc.2", "1.3.0-rc.10", false],
    ["1.3.0-rc.10", "1.3.0-rc.2", true],
    ["1.3.0-beta", "1.3.0-alpha.1", true],
    ["2.0.0", "2.0.0+local", false],
    ["javascript:alert(1)", "1.0.0", null],
    ["1.0.0", "", null],
    [`${"9".repeat(300)}.0.0`, "1.0.0", null],
  ])(
    "orders pre-releases and refuses what is not a version: %s against %s",
    (offered, installed, expected) => {
      expect(hasNewerVersion(offered, installed)).toBe(expected);
    },
  );
});

describe("an extension installed at a pre-release whose opt-in is turned off", () => {
  it("is shown the stable entry and offered no downgrade, until a newer stable version", () => {
    const [shown] = selectCatalogEntries([stable, pre], new Set());
    expect(shown?.version).toBe("1.2.0");
    expect(hasNewerVersion(shown?.version, "1.3.0-rc.1")).toBe(false);
    expect(hasNewerVersion("1.3.0", "1.3.0-rc.1")).toBe(true);
  });
});

describe("prereleaseOptIns", () => {
  it("reads the extensions the administrator opted in through the extension policy", async () => {
    extensionSettings.set("extensions.prereleaseOptIn", ["maps", "wx"]);
    expect(await prereleaseOptIns()).toEqual(new Set(["maps", "wx"]));
  });
});
