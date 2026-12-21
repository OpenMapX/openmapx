import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { expect, it, vi } from "vitest";
import { acquiredIdentity } from "../../data-operations";
import { StateStore } from "../../state";
import { resolveOperationsProfile } from "../transitous/operations-profile";
import { createSingleFlightController } from "../transitous/single-flight";
import { createDataExecutionDispatcher } from "./dispatch";
import type { DataExecutionContext } from "./runtime";

it("rechecks the applied revision and original OSM publication under transit ownership", async () => {
  const root = mkdtempSync(join(tmpdir(), "refresh-transit-"));
  const data = join(root, "data");
  const sql = postgres();
  try {
    const dir = join(root, "state/data-manager/applied");
    const file = join(data, "osm/de.osm.pbf");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(data, "osm"), { recursive: true });
    writeFileSync(file, "first");
    const revisionId = `cfg1_${"a".repeat(43)}`;
    writeFileSync(join(dir, "plan.json"), JSON.stringify({ revisionId, region: null, plan: [] }));
    const osmOperationKey = "opk1_abcdefghijklmnop";
    const source = {
      operationKey: osmOperationKey,
      kind: "download-osm",
      status: "succeeded",
      publication: "committed",
      result: { kind: "download-osm", sourceIdentity: acquiredIdentity(data, "osm") },
    };
    const lookup = vi.fn().mockResolvedValue({ status: source });
    const context = {
      execution: { executionId: "test" },
      dataRoot: data,
      targetAuthority: {},
      assertForward: vi.fn(),
      store: { lookup },
    } as unknown as DataExecutionContext;
    // Stop at the first transit reservation. No real worker or database connection.
    const reserveOwned = vi.fn(() => false);
    const { dispatch } = createDataExecutionDispatcher({
      dataDir: data,
      configurationInfraDir: root,
      sql,
      state: new StateStore(data),
      operationsPolicy: resolveOperationsProfile({ countries: ["de"] }),
      singleFlight: { ...createSingleFlightController(), reserveOwned },
    });
    const standalone = { kind: "transit-sync" as const, countries: ["de"] };
    const input = { ...standalone, refresh: { revisionId, osmOperationKey } };
    const run = () => dispatch(input, context);
    await expect(dispatch(input, { ...context, targetAuthority: undefined })).rejects.toThrow(
      "no lease",
    );
    await expect(
      dispatch({ ...standalone, refresh: { revisionId: `cfg1_${"b".repeat(43)}` } }, context),
    ).rejects.toThrow("generation conflict");
    expect(lookup).not.toHaveBeenCalled();
    for (const status of [
      null,
      { ...source, status: "failed" },
      { ...source, publication: "unknown" },
      { ...source, result: { kind: "download-osm" } },
    ]) {
      lookup.mockResolvedValueOnce(status ? { status } : null);
      await expect(run()).rejects.toThrow(/Street acquisition|Acquired input/);
    }
    expect(lookup).toHaveBeenLastCalledWith(osmOperationKey);
    writeFileSync(join(data, "other"), "second");
    renameSync(join(data, "other"), file);
    await expect(run()).rejects.toThrow("Acquired input changed");
    expect(reserveOwned).not.toHaveBeenCalled();
    source.result.sourceIdentity = acquiredIdentity(data, "osm");
    await expect(run()).rejects.toThrow("Transit reservation is busy");
    lookup.mockClear();
    await expect(dispatch(standalone, context)).rejects.toThrow("Transit reservation is busy");
    expect(lookup).not.toHaveBeenCalled();
    expect(reserveOwned).toHaveBeenCalledTimes(2);
  } finally {
    await sql.end();
    rmSync(root, { recursive: true, force: true });
  }
});
