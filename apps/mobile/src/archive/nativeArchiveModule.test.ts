import {
  createNativeArchivePort,
  instanceArchiveKey,
  NativeArchiveError,
} from "./nativeArchiveModule";

jest.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  CryptoEncoding: { HEX: "hex" },
  digestStringAsync: jest.fn(async (_alg: string, value: string) =>
    value === "https://openmapx.com" ? "a".repeat(64) : "b".repeat(64),
  ),
}));

const KEY = "a".repeat(64);
const PACKAGE_ID = `omp2-${"1".repeat(64)}`;

describe("nativeArchiveModule", () => {
  it("normalizes exact origin to a lowercase 64-hex instance key", async () => {
    expect(await instanceArchiveKey("https://openmapx.com/path")).toBe("a".repeat(64));
    expect(await instanceArchiveKey("https://second.example:8443")).toBe("b".repeat(64));
  });

  it("validates identifiers before invoking native and maps native error codes", async () => {
    const native = {
      isAvailableAsync: jest.fn().mockResolvedValue(true),
      listPackagesAsync: jest.fn().mockResolvedValue({ records: [] }),
      getPackageAsync: jest.fn().mockResolvedValue({ errorCode: "not-found" }),
      putPackageAsync: jest.fn().mockResolvedValue({ ok: true }),
      deletePackageAsync: jest.fn().mockResolvedValue({ ok: true }),
      statArchiveAsync: jest.fn().mockResolvedValue({ exists: false, byteLength: 0 }),
      readArchiveAsync: jest
        .fn()
        .mockResolvedValue({ offset: 0, data: "", byteLength: 0, eof: true }),
      appendArchiveAsync: jest.fn().mockResolvedValue({ byteLength: 3 }),
      truncateArchiveAsync: jest.fn().mockResolvedValue({ byteLength: 0 }),
      finalizeArchiveAsync: jest.fn().mockResolvedValue({ errorCode: "checksum-mismatch" }),
      verifyArchiveAsync: jest
        .fn()
        .mockResolvedValue({ ok: false, byteLength: 0, reason: "missing" }),
      estimateStorageAsync: jest.fn().mockResolvedValue({ usage: 0 }),
      readGlyphAsync: jest.fn().mockResolvedValue({
        exists: false,
        offset: 0,
        data: "",
        byteLength: 0,
        totalBytes: 0,
        eof: true,
      }),
      writeGlyphAsync: jest.fn().mockResolvedValue({ ok: true }),
      deleteGlyphAsync: jest.fn().mockResolvedValue({ ok: true }),
      deleteInstanceAsync: jest.fn().mockResolvedValue({ ok: true }),
    };
    const port = createNativeArchivePort(native);

    await expect(port.listPackages("../escape")).rejects.toMatchObject({ code: "invalid-data" });
    expect(native.listPackagesAsync).not.toHaveBeenCalled();

    await expect(port.getPackage(KEY, PACKAGE_ID)).rejects.toEqual(
      new NativeArchiveError("not-found"),
    );
    await expect(port.finalizeArchive(KEY, PACKAGE_ID, "c".repeat(64), 100)).rejects.toEqual(
      new NativeArchiveError("checksum-mismatch"),
    );

    await port.deleteInstance(KEY);
    expect(native.deleteInstanceAsync).toHaveBeenCalledWith(KEY);
  });
});
