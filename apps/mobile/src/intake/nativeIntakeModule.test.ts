import { requireOptionalNativeModule } from "expo";
import fixtures from "../../modules/openmapx-intake/android/src/test/resources/intake-metadata.json";
import { createNativeIntakePort } from "./nativeIntakeModule";

jest.mock("expo", () => ({ requireOptionalNativeModule: jest.fn() }));
const load = jest.mocked(requireOptionalNativeModule);
const id = "12345678-1234-4234-8234-123456789abc";
afterEach(() => jest.resetAllMocks());
it("does not crash an older binary without the module", async () => {
  load.mockReturnValue(null);
  const port = createNativeIntakePort();
  expect(await port.available()).toBe(false);
  await expect(port.list()).rejects.toMatchObject({ code: "unavailable" });
});
it("refuses native paths and malformed metadata at the module boundary", async () => {
  load.mockReturnValue({
    listAsync: async () => ({
      items: [
        {
          id,
          name: "route.gpx",
          kind: "file",
          format: "gpx",
          byteLength: 10,
          createdAtMs: 1,
          path: "/private/secret",
        },
      ],
    }),
  } as never);
  await expect(createNativeIntakePort().list()).rejects.toMatchObject({ code: "invalid-data" });
});
it("retains a closed native error code without its native exception text", async () => {
  load.mockReturnValue({ listAsync: async () => ({ errorCode: "inbox-full" }) } as never);
  await expect(createNativeIntakePort().list()).rejects.toMatchObject({
    code: "inbox-full",
    message: "inbox-full",
  });
});
it("validates chunk arguments before calling native and forwards only the opaque id", async () => {
  const readChunkAsync = jest
    .fn()
    .mockResolvedValue({ id, offset: 0, data: "YQ==", byteLength: 1, eof: true });
  const completeAsync = jest.fn().mockResolvedValue({ ok: true });
  load.mockReturnValue({ readChunkAsync, completeAsync } as never);
  const port = createNativeIntakePort();
  await expect(port.read("../secret", 0)).rejects.toMatchObject({ code: "invalid-data" });
  expect(readChunkAsync).not.toHaveBeenCalled();
  expect((await port.read(id, 0)).data).toBe("YQ==");
  await port.complete(id);
  expect(completeAsync).toHaveBeenCalledWith(id);
});

describe("native inbox contract", () => {
  const descriptor = {
    id,
    kind: "file",
    name: "route.gpx",
    format: "gpx",
    byteLength: 1,
    createdAtMs: fixtures.now,
  };
  function withItems(items: unknown[]) {
    jest.spyOn(Date, "now").mockReturnValue(fixtures.now);
    load.mockReturnValue({ listAsync: async () => ({ items }) } as never);
    return createNativeIntakePort();
  }

  it.each(fixtures.cases)(
    "validates the same metadata as both native stores ($#)",
    async ({ item, valid }) => {
      const entry = { id: fixtures.id, createdAtMs: fixtures.now, ...item };
      const listed = withItems([entry]).list();
      if (valid) await expect(listed).resolves.toEqual([entry]);
      else await expect(listed).rejects.toMatchObject({ code: "invalid-data" });
    },
  );

  it("does not grant authority for a non-canonical or non-generated ID", async () => {
    const completeAsync = jest.fn().mockResolvedValue({ ok: true });
    for (const id of fixtures.invalidIds) {
      await expect(withItems([{ ...descriptor, id }]).list()).rejects.toMatchObject({
        code: "invalid-data",
      });
      load.mockReturnValue({ completeAsync } as never);
      await expect(createNativeIntakePort().complete(id)).rejects.toMatchObject({
        code: "invalid-data",
      });
    }
    expect(completeAsync).not.toHaveBeenCalled();
  });

  it("advertises only a literal native availability response", async () => {
    load.mockReturnValue({ isAvailableAsync: async () => "false" } as never);
    expect(await createNativeIntakePort().available()).toBe(false);
  });

  it("refuses duplicate IDs and independent quota overruns", async () => {
    const items = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...descriptor, id: id.slice(0, -1) + i }));
    for (const entries of [
      [descriptor, descriptor],
      items(9),
      items(5).map((item) => ({ ...item, byteLength: 5 * 1024 * 1024 })),
      items(3).map(({ id, createdAtMs }) => ({
        id,
        createdAtMs,
        name: "OpenMapX",
        kind: "error",
        byteLength: 0,
        errorCode: "expired",
      })),
    ]) {
      await expect(withItems(entries).list()).rejects.toMatchObject({ code: "invalid-data" });
    }
  });

  it("transfers a full 24 KiB block and a final partial block", async () => {
    const first = { id, offset: 0, data: "AAAA".repeat(8192), byteLength: 24576, eof: false };
    const last = { id, offset: 24576, data: "YWI=", byteLength: 2, eof: true };
    load.mockReturnValue({
      readChunkAsync: async (_id: string, offset: number) => (offset ? last : first),
    } as never);
    const port = createNativeIntakePort();
    await expect(port.read(id, 0)).resolves.toEqual(first);
    await expect(port.read(id, 24576)).resolves.toEqual(last);
  });

  it.each([
    { data: "", byteLength: 0, eof: true },
    { data: "YQ==", byteLength: 2, eof: true },
    { data: "YQ==", byteLength: 1, eof: false },
    { data: "YQ==", byteLength: 1, eof: true, offset: 1 },
  ])("rejects malformed or partial native chunks (%#)", async (chunk) => {
    load.mockReturnValue({ readChunkAsync: async () => ({ id, offset: 0, ...chunk }) } as never);
    await expect(createNativeIntakePort().read(id, 0)).rejects.toMatchObject({
      code: "invalid-data",
    });
  });
});
