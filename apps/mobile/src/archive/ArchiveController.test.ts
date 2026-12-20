import { MOBILE_PROTOCOL_MAX, type WebToNativeMessage } from "@openmapx/core/navigation";
import { ArchiveController } from "./ArchiveController";
import { NativeArchiveError, type NativeArchivePort } from "./nativeArchiveModule";

const INSTANCE_A = "a".repeat(64);
const INSTANCE_B = "b".repeat(64);
const PACKAGE_ID = `omp2-${"1".repeat(64)}`;
const SHA256 = "2".repeat(64);
const ASSET_KEY = "3".repeat(64);

const SAMPLE_RECORD = {
  id: PACKAGE_ID,
  name: "Berlin",
  manifest: {
    schemaVersion: 2 as const,
    packageId: PACKAGE_ID,
    requestKey: "req-1",
    dataset: {
      id: "openmapx" as const,
      version: "2026-01",
      generatedAt: "2026-01-01T00:00:00.000Z",
      sourceMaxZoom: 14,
      tileSchema: "openmaptiles" as const,
    },
    coverage: {
      bbox: { west: 13.2, south: 52.4, east: 13.6, north: 52.6 },
      minZoom: 10,
      maxZoom: 14,
    },
    archive: {
      url: `/api/offline/packages/${PACKAGE_ID}/archive`,
      contentType: "application/vnd.pmtiles" as const,
      byteLength: 1024,
      sha256: SHA256,
      etag: `sha256-${SHA256}`,
    },
    glyphs: {
      version: "glyphs-v1",
      urlTemplate: "/api/offline/packages/glyphs/glyphs-v1/{fontstack}/{range}.pbf",
    },
    attribution: ["© OpenStreetMap contributors"],
  },
  status: "downloading" as const,
  bytesReceived: 1024,
  bytesTotal: 1024,
  verifiedPrefixBytes: 1024,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

function command(
  type: WebToNativeMessage["type"],
  payload: Record<string, unknown>,
  overrides: { nonce?: string; generation?: number; messageId?: string } = {},
) {
  return {
    protocolVersion: MOBILE_PROTOCOL_MAX,
    type,
    messageId: overrides.messageId ?? "w1",
    channelNonce: overrides.nonce ?? "nonce-1",
    channelGeneration: overrides.generation ?? 1,
    sentAtMs: 1_700_000_000_000,
    payload,
  } as WebToNativeMessage & { channelGeneration: number };
}

function createFakePort(): jest.Mocked<NativeArchivePort> {
  return {
    available: jest.fn().mockResolvedValue(true),
    listPackages: jest.fn().mockResolvedValue([]),
    getPackage: jest
      .fn()
      .mockResolvedValue({ record: SAMPLE_RECORD, readyBytes: null, partialBytes: 1024 }),
    putPackage: jest.fn().mockResolvedValue(undefined),
    deletePackage: jest.fn().mockResolvedValue(undefined),
    statArchive: jest.fn().mockResolvedValue({ exists: true, byteLength: 1024 }),
    readArchive: jest.fn().mockResolvedValue({ offset: 0, data: "AQID", byteLength: 3, eof: true }),
    appendArchive: jest.fn().mockResolvedValue({ byteLength: 3 }),
    truncateArchive: jest.fn().mockResolvedValue({ byteLength: 0 }),
    finalizeArchive: jest.fn().mockResolvedValue({ byteLength: 1024, sha256: SHA256 }),
    verifyArchive: jest.fn().mockResolvedValue({ ok: true, byteLength: 1024 }),
    estimateStorage: jest.fn().mockResolvedValue({ usage: 2048, available: 100_000 }),
    readGlyph: jest.fn().mockResolvedValue({
      exists: true,
      offset: 0,
      data: "AQID",
      byteLength: 3,
      totalBytes: 3,
      eof: true,
    }),
    writeGlyph: jest.fn().mockResolvedValue(undefined),
    deleteGlyph: jest.fn().mockResolvedValue(undefined),
    deleteInstance: jest.fn().mockResolvedValue(undefined),
  };
}

describe("ArchiveController", () => {
  it("scopes every command to the mounted server origin key and fences replies to the requesting document", async () => {
    const port = createFakePort();
    const sent: Array<{ type: string; payload: unknown; options: unknown }> = [];
    const controller = new ArchiveController({
      port,
      instanceOrigin: "https://server-a.example",
      resolveInstanceKey: async (origin) =>
        origin === "https://server-a.example" ? INSTANCE_A : INSTANCE_B,
      isCurrent: () => true,
      send: (type, payload, options) => sent.push({ type, payload, options }),
    });

    await controller.dispatch(
      command("archive.list", {}, { nonce: "n-a", generation: 2, messageId: "m-1" }),
    );
    expect(port.listPackages).toHaveBeenCalledWith(INSTANCE_A);
    expect(sent[0]).toEqual({
      type: "archive.listed",
      payload: { records: [] },
      options: { forMessageId: "m-1", channelNonce: "n-a", channelGeneration: 2 },
    });

    await controller.dispatch(
      command("archive.finalize", { packageId: PACKAGE_ID }, { messageId: "m-2" }),
    );
    expect(port.finalizeArchive).toHaveBeenCalledWith(INSTANCE_A, PACKAGE_ID, SHA256, 1024);
    expect(sent[1]?.type).toBe("archive.finalized");

    await controller.dispatch(
      command("archive.glyph-write", {
        version: "glyphs-v1",
        assetKey: ASSET_KEY,
        offset: 0,
        data: "AQID",
        byteLength: 3,
        eof: true,
      }),
    );
    expect(port.writeGlyph).toHaveBeenCalledWith(
      INSTANCE_A,
      "glyphs-v1",
      ASSET_KEY,
      0,
      "AQID",
      3,
      true,
    );
  });

  it("drops stale-document mutations without touching storage", async () => {
    const port = createFakePort();
    const sent: unknown[] = [];
    let active = true;
    const controller = new ArchiveController({
      port,
      instanceOrigin: "https://server-a.example",
      resolveInstanceKey: async () => {
        active = false;
        return INSTANCE_A;
      },
      isCurrent: () => active,
      send: (type, payload, options) => sent.push({ type, payload, options }),
    });

    await controller.dispatch(command("archive.delete", { packageId: PACKAGE_ID }));
    expect(port.deletePackage).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it("reports checksum-mismatch and missing-record failures as correlated native.error replies", async () => {
    const port = createFakePort();
    port.finalizeArchive.mockRejectedValueOnce(new NativeArchiveError("checksum-mismatch"));
    const sent: Array<{ type: string; payload: unknown }> = [];
    const controller = new ArchiveController({
      port,
      instanceOrigin: "https://server-a.example",
      resolveInstanceKey: async () => INSTANCE_A,
      isCurrent: () => true,
      send: (type, payload) => sent.push({ type, payload }),
    });

    await controller.dispatch(command("archive.finalize", { packageId: PACKAGE_ID }));
    expect(sent[0]).toEqual({ type: "native.error", payload: { code: "checksum-mismatch" } });

    port.getPackage.mockResolvedValueOnce({ record: null, readyBytes: null, partialBytes: null });
    await controller.dispatch(command("archive.finalize", { packageId: PACKAGE_ID }));
    expect(sent[1]).toEqual({ type: "native.error", payload: { code: "not-found" } });
  });
});
