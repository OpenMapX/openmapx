import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { expect, it, vi } from "vitest";
import { acquiredIdentity } from "../../data-operations";
import { StateStore } from "../../state";
import { resolveOperationsProfileFromEnv } from "../transitous/operations-profile";
import { createSingleFlightController } from "../transitous/single-flight";
import { createDataExecutionDispatcher } from "./dispatch";
import type { DataExecutionContext } from "./runtime";

it("rechecks the applied revision and original OSM publication under transit ownership", async () => {
  const root = mkdtempSync(join(tmpdir(), "refresh-transit-"));
  const data = join(root, "data");
  const sql = postgres();
  try {
    const dir = join(root, "state/data-manager/applied");
    const region = "europe/germany";
    const file = join(data, "osm/europe-germany.osm.pbf");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(data, "osm"), { recursive: true });
    writeFileSync(file, "first");
    writeFileSync(join(data, "osm/europe-france.osm.pbf"), "other region");
    const revisionId = `cfg1_${"a".repeat(43)}`;
    const facts = {
      version: 1,
      enabled: ["motis"],
      region,
      motisRegion: region,
      countries: ["DE"],
      basemap: "build",
    };
    writeFileSync(join(dir, "plan.json"), JSON.stringify({ revisionId, region, facts, plan: [] }));
    const osmOperationKey = "opk1_abcdefghijklmnop";
    const source = {
      operationKey: osmOperationKey,
      kind: "download-osm",
      status: "succeeded",
      publication: "committed",
      result: { kind: "download-osm", region, sourceIdentity: acquiredIdentity(data, "osm") },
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
    const worker = (motisRegion: string) =>
      createDataExecutionDispatcher({
        dataDir: data,
        configurationInfraDir: root,
        sql,
        state: new StateStore(data),
        operationsPolicy: resolveOperationsProfileFromEnv({
          TRANSITOUS_COUNTRIES: "de",
          MOTIS_REGION: motisRegion,
        }),
        singleFlight: { ...createSingleFlightController(), reserveOwned },
      });
    const { dispatch } = worker(region);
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
    // Both files match the directory identity. The old container still points
    // at France even though the newly applied generation selected Germany.
    const stale = worker("europe/france");
    await expect(stale.dispatch(input, context)).rejects.toThrow(/MOTIS.*region/);
    const unconfigured = worker("");
    await expect(unconfigured.dispatch(input, context)).rejects.toThrow(/MOTIS.*region/);
    lookup.mockResolvedValueOnce({
      status: { ...source, result: { ...source.result, region: "europe/france" } },
    });
    await expect(stale.dispatch(input, context)).rejects.toThrow(/MOTIS.*region/);
    writeFileSync(join(data, "other"), "second");
    renameSync(join(data, "other"), file);
    await expect(run()).rejects.toThrow("Acquired input changed");
    expect(reserveOwned).not.toHaveBeenCalled();
    source.result.sourceIdentity = acquiredIdentity(data, "osm");
    await expect(run()).rejects.toThrow("Transit reservation is busy");
    lookup.mockClear();
    await expect(dispatch(standalone, context)).rejects.toThrow("Transit reservation is busy");
    await expect(
      stale.dispatch({ ...standalone, refresh: { revisionId } }, context),
    ).rejects.toThrow("Transit reservation is busy");
    expect(lookup).not.toHaveBeenCalled();
    expect(reserveOwned).toHaveBeenCalledTimes(3);

    // When neither setting supplies a default, --region can select the download.
    const explicitRevision = `cfg1_${"c".repeat(43)}`;
    writeFileSync(
      join(dir, "plan.json"),
      JSON.stringify({
        revisionId: explicitRevision,
        region: null,
        plan: [],
        facts: { ...facts, region: null, motisRegion: null },
      }),
    );
    await expect(
      unconfigured.dispatch(
        {
          ...standalone,
          refresh: { revisionId: explicitRevision, osmOperationKey },
        },
        context,
      ),
    ).rejects.toThrow("Transit reservation is busy");
  } finally {
    await sql.end();
    rmSync(root, { recursive: true, force: true });
  }
});
