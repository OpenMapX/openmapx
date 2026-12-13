import { standaloneInventoryEntrySchema } from "@openmapx/core/api-contracts";
import { expect, it } from "vitest";
import type { AgentInstalledIntegration } from "../agent-integrations";
import { mergeStandaloneInventory } from "./inventory";

function recorded(overrides: Partial<AgentInstalledIntegration> = {}): AgentInstalledIntegration {
  return {
    integrationId: "trail",
    status: "ok",
    extensionId: null,
    files: [{ path: "manifest.json", sha256: "b".repeat(64) }],
    source: {
      kind: "artifact",
      url: "https://example.org/private/archive.tar.gz",
      sha256: "a".repeat(64),
    },
    pending: null,
    reason: null,
    ...overrides,
  };
}
const empty = { integrations: [], parents: [], components: [] };
const catalog = {
  integrations: [{ id: "trail", installedVersion: "1.2.0" }],
  parents: [{ id: "outdoors" }],
  components: [{ componentId: "trail", extensionId: "outdoors" }],
};
const snapshot = (entry: AgentInstalledIntegration) => ({ integrations: [entry], unrecorded: [] });

it("reports the host record, never publishes the source URL or labels an archive digest as the tree", () => {
  const [entry] = mergeStandaloneInventory({ ...empty, snapshot: snapshot(recorded()) });
  expect(standaloneInventoryEntrySchema.parse(entry)).toEqual({
    integrationId: "trail",
    ownership: "standalone",
    extensionId: null,
    version: null,
    provenance: "artifact",
    removable: false,
    contentDigest: null,
    denialReason: null,
  });
  expect(JSON.stringify(entry)).not.toContain("private");
});
it("distinguishes a host upload from an unrecorded directory without offering removal", () => {
  const entries = mergeStandaloneInventory({
    ...empty,
    snapshot: {
      integrations: [recorded({ source: { kind: "upload", sha256: "a".repeat(64) } })],
      unrecorded: ["old"],
    },
  });
  expect(entries).toMatchObject([
    {
      integrationId: "old",
      ownership: "unmanaged",
      provenance: null,
      removable: false,
      denialReason: expect.stringMatching(/record/i),
    },
    {
      integrationId: "trail",
      ownership: "standalone",
      provenance: "uploaded-artifact",
      removable: false,
    },
  ]);
});
it("reports a package owner and version only when installation, component and record agree", () => {
  const [entry] = mergeStandaloneInventory({
    ...catalog,
    snapshot: snapshot(recorded({ extensionId: "outdoors" })),
  });
  expect(entry).toMatchObject({
    ownership: "extension",
    extensionId: "outdoors",
    version: "1.2.0",
    provenance: null,
    removable: false,
  });
});
it.each([
  { label: "missing parent", rows: { ...catalog, parents: [] } },
  { label: "missing installation", rows: { ...catalog, integrations: [] } },
  { label: "missing component", rows: { ...catalog, components: [] } },
  {
    label: "duplicate components",
    rows: { ...catalog, components: [...catalog.components, ...catalog.components] },
  },
  {
    label: "foreign owner",
    rows: { ...catalog, components: [{ componentId: "trail", extensionId: "other" }] },
  },
])("flags a $label as a conflict", ({ rows }) => {
  const [entry] = mergeStandaloneInventory({
    ...rows,
    snapshot: snapshot(recorded({ extensionId: "outdoors" })),
  });
  expect(entry).toMatchObject({
    ownership: "conflict",
    removable: false,
    denialReason: expect.any(String),
  });
});
it("does not claim a host install for a database-only integration or a conflicting component", () => {
  for (const files of [{ integrations: [], unrecorded: [] }, snapshot(recorded())]) {
    expect(mergeStandaloneInventory({ ...catalog, snapshot: files })[0]).toMatchObject({
      ownership: "conflict",
      removable: false,
    });
  }
});
it("explains interrupted and damaged records without leaking their files or transactions", () => {
  for (const [changes, text] of [
    [{ pending: { transactionId: `itx1_${"c".repeat(24)}` } }, /unfinished/i],
    [{ status: "needs_reinstall" }, /reinstall/i],
  ] as const) {
    const [entry] = mergeStandaloneInventory({ ...empty, snapshot: snapshot(recorded(changes)) });
    expect(standaloneInventoryEntrySchema.parse(entry)).toMatchObject({
      removable: false,
      denialReason: expect.stringMatching(text),
    });
    expect(JSON.stringify(entry)).not.toMatch(/itx1_|manifest.json/);
  }
});

it("explains an unfinished package install before its component rows exist", () => {
  const [entry] = mergeStandaloneInventory({
    ...empty,
    snapshot: snapshot(
      recorded({ extensionId: "outdoors", pending: { transactionId: `itx1_${"c".repeat(24)}` } }),
    ),
  });
  expect(entry).toMatchObject({
    extensionId: "outdoors",
    removable: false,
    denialReason: expect.stringMatching(/unfinished/i),
  });
});

it("names an unambiguous owner even when the record is missing", () => {
  const [entry] = mergeStandaloneInventory({
    ...catalog,
    snapshot: { integrations: [], unrecorded: [] },
  });
  expect(entry).toMatchObject({ extensionId: "outdoors", ownership: "conflict", removable: false });
});
