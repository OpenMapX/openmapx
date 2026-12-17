import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as c from "@openmapx/core/build-artifacts";
import { expect, it, vi } from "vitest";
import {
  admittedRoot,
  terminalWithoutEffect,
} from "../../core/src/build-artifacts/test-fixtures/authority";
import { pruneHostControlRecords } from "../src/lib/control-context";

it("reclaims an expired host-command family before another standalone command", async () => {
  const root = mkdtempSync(join(tmpdir(), "omx-host-retention-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await c.provisionControlDirectories(root);
  const owner = await admittedRoot(root);
  await terminalWithoutEffect(owner.authority);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 96 * 3600_000);
  try {
    await pruneHostControlRecords(owner.installation);
    await expect(
      c.restoreAdmittedControlExecution(owner.installation, owner.execution),
    ).rejects.toThrow();
  } finally {
    clock.mockRestore();
    c.closeControlInstallation(owner.installation);
    rmSync(root, { recursive: true, force: true });
  }
});
