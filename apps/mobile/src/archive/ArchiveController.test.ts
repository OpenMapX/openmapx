import { MOBILE_PROTOCOL_MAX, type WebToNativeMessage } from "@openmapx/core/navigation";
import { ArchiveController } from "./ArchiveController";
import { SAMPLE_RECORD } from "./archiveFixture";
import { NativeArchiveError, type NativeArchivePort } from "./nativeArchiveModule";

const INSTANCE_A = "a".repeat(64);
const INSTANCE_B = "b".repeat(64);
const PACKAGE_ID = `omp2-${"1".repeat(64)}`;
const SHA256 = "2".repeat(64);
const ASSET_KEY = "3".repeat(64);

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
    getPackage: jest.fn().mockResolvedValue({
      record: SAMPLE_RECORD,
      readyBytes: null,
      partialBytes: 1024,
      revision: SHA256,
    }),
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
    expect(port.finalizeArchive).toHaveBeenCalledWith(INSTANCE_A, PACKAGE_ID, SHA256, 1024, SHA256);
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

  it("refuses replacement, reads and unconfirmed deletion of unavailable data", async () => {
    const port = createFakePort();
    const entry = {
      packageId: PACKAGE_ID,
      state: "unsupported" as const,
      readyBytes: 123456,
      partialBytes: null,
    };
    port.getPackage.mockResolvedValue(entry);
    const sent: unknown[] = [];
    const controller = new ArchiveController({
      port,
      instanceOrigin: "https://server.example",
      resolveInstanceKey: async () => INSTANCE_A,
      isCurrent: () => true,
      send: (type, payload) => sent.push({ type, payload }),
    });
    for (const type of [
      "archive.put",
      "archive.read",
      "archive.append",
      "archive.truncate",
      "archive.verify",
      "archive.finalize",
      "archive.delete",
    ] as const) {
      await controller.dispatch(command(type, { packageId: PACKAGE_ID, record: SAMPLE_RECORD }));
      expect(sent.at(-1)).toMatchObject({
        type: "native.error",
        payload: { code: "invalid-data" },
      });
    }
    await controller.dispatch(
      command("archive.delete", { packageId: PACKAGE_ID, unavailable: entry }),
    );
    expect(sent.at(-1)).toMatchObject({ type: "archive.ok" });
    expect(port.deletePackage).toHaveBeenCalledTimes(1);
    port.getPackage.mockResolvedValueOnce({
      record: SAMPLE_RECORD,
      readyBytes: null,
      partialBytes: 1024,
    });
    await controller.dispatch(
      command("archive.delete", { packageId: PACKAGE_ID, unavailable: entry }),
    );
    expect(sent.at(-1)).toMatchObject({ type: "native.error" });
    expect(port.deletePackage).toHaveBeenCalledTimes(1);
  });

  it("does not restore a record removed while the page was reconciling its list", async () => {
    const port = createFakePort();
    port.getPackage.mockResolvedValue({ record: null, readyBytes: null, partialBytes: null });
    const sent: unknown[] = [];
    const controller = new ArchiveController({
      port,
      instanceOrigin: "https://server.example",
      resolveInstanceKey: async () => INSTANCE_A,
      isCurrent: () => true,
      send: (type, payload) => sent.push({ type, payload }),
    });
    await controller.dispatch(
      command("archive.put", { record: SAMPLE_RECORD, reconcileFrom: SAMPLE_RECORD.updatedAt }),
    );
    expect(sent).toEqual([{ type: "native.error", payload: { code: "invalid-data" } }]);
    expect(port.putPackage).not.toHaveBeenCalled();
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
