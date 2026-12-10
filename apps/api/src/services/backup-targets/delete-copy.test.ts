import { beforeEach, describe, expect, it } from "vitest";
import {
  type FakeBackupTarget,
  fakeBackupTarget,
} from "../../__tests__/support/fake-backup-target";
import { deleteTargetCopy } from "./delete-copy";

const ME = "11111111-1111-4111-8111-111111111111";
const THEM = "22222222-2222-4222-8222-222222222222";

let target: FakeBackupTarget;
const store = (...names: string[]) => {
  for (const name of names)
    target.objects.set(name, { bytes: new Uint8Array([1]), lastModified: "2026-12-01T00:00:00Z" });
};

beforeEach(() => {
  target = fakeBackupTarget();
});

describe("deleteTargetCopy", () => {
  it("deletes this instance's sidecar first, then its payloads, and nothing else", async () => {
    store(
      `${ME}.b1.omxbackup.age`,
      `${ME}.b1.omxbackup`,
      `${ME}.b1.omxbackup.json`,
      `${ME}.b1.x.omxbackup.json`,
      `${THEM}.b1.omxbackup.json`,
    );
    const deleted = await deleteTargetCopy(
      { id: "t", provider: target },
      ME,
      "b1",
      new AbortController().signal,
    );
    expect(deleted).toEqual([
      `${ME}.b1.omxbackup.json`,
      `${ME}.b1.omxbackup.age`,
      `${ME}.b1.omxbackup`,
    ]);
    expect(target.calls().filter((call) => call.startsWith("delete "))).toEqual(
      deleted.map((name) => `delete ${name}`),
    );
    expect([...target.objects.keys()].sort()).toEqual(
      [`${ME}.b1.x.omxbackup.json`, `${THEM}.b1.omxbackup.json`].sort(),
    );
  });

  it("deletes nothing when the target holds no copy of that name", async () => {
    store(`${THEM}.b1.omxbackup.json`);
    expect(
      await deleteTargetCopy({ id: "t", provider: target }, ME, "b1", new AbortController().signal),
    ).toEqual([]);
    expect(target.calls()).toEqual(["list"]);
  });

  it("keeps the payload when the sidecar delete fails, so the copy stays whole", async () => {
    store(`${ME}.b1.omxbackup.json`, `${ME}.b1.omxbackup`);
    target.failing("delete", new Error("Access denied"));
    await expect(
      deleteTargetCopy({ id: "t", provider: target }, ME, "b1", new AbortController().signal),
    ).rejects.toThrow(/Access denied/);
    expect(target.calls()).toEqual(["list", `delete ${ME}.b1.omxbackup.json`]);
  });
});
