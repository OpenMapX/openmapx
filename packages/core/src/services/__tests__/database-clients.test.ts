import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { databaseClients, parseStackModel } from "../database-clients";
import { findServiceManifestDirs } from "../manifest-discovery";

const stack = (services: object) => parseStackModel(JSON.stringify({ name: "openmapx", services }));

describe("the clients of a database service", () => {
  it("finds whoever waits for it, shares a network with it or names it", () => {
    const model = stack({
      postgis: { networks: { openmapx: null, "openmapx-ext-postgis": null } },
      waits: { depends_on: { postgis: { condition: "service_healthy" } } },
      granted: { networks: { "openmapx-ext-postgis": { aliases: ["granted"] } } },
      names: { environment: { DATABASE_URL: "postgresql://a@openmapx-postgis:5432/b" } },
      runs: { command: ["tool", "--host=openmapx-postgis"] },
      inside: { network_mode: "service:postgis" },
      other: { environment: { HOST: "openmapx-dawarich-postgis" }, networks: { openmapx: null } },
      exporter: { environment: { SELF: "openmapx-postgis-exporter" } },
    });
    expect(databaseClients(model, "postgis")).toEqual([
      "waits",
      "granted",
      "names",
      "runs",
      "inside",
    ]);
    expect(databaseClients(model, "dawarich-postgis")).toEqual(["other"]);
  });

  it("takes output it cannot read for no stack at all", () => {
    for (const output of ["", "{}", '{"services":[]}', '{"services":{"api":"text"}}'])
      expect(() => parseStackModel(output)).toThrow(/could not be read/);
  });

  it("finds every service of this repository that connects to a database", () => {
    const manifests = findServiceManifestDirs(
      join(import.meta.dirname, "../../../../../services"),
    ).map(
      (directory) =>
        JSON.parse(readFileSync(join(directory, "service.json"), "utf8")) as {
          id: string;
          container: { environment?: Record<string, string>; dependsOn?: { service: string }[] };
        },
    );
    const model = stack(
      Object.fromEntries(
        manifests.map(({ id, container }) => [
          id,
          {
            environment: container.environment,
            depends_on: Object.fromEntries(
              (container.dependsOn ?? []).map(({ service }) => [service, {}]),
            ),
          },
        ]),
      ),
    );
    for (const database of ["postgis", "dawarich-postgis"]) {
      const connects = manifests.flatMap(({ id, container }) =>
        Object.values(container.environment ?? {}).some((value) =>
          new RegExp(`(?:@|^)openmapx-${database}(?::|$)`).test(value),
        )
          ? [id]
          : [],
      );
      expect(connects.length).toBeGreaterThan(1);
      expect(databaseClients(model, database)).toEqual(expect.arrayContaining(connects));
    }
  });
});
