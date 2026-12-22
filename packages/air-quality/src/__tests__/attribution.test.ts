import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { expect, it } from "vitest";
import { airQualityCredits } from "../attribution";
import type { AirQualityEvidence } from "../types";

it("keeps distinct referenced grants, owner and derivation without crediting unrelated sources", () => {
  const record = (term: string) => {
    const source = {
      sourceId: "openaq",
      name: "Provider",
      owner: "Station",
      url: "https://example.test",
      attribution: "Station credit",
      licensing: licensingFromDeclaration(term),
      methodologyUrl: null,
    };
    return {
      sourceIds: ["openaq"],
      sources: [source, { ...source, sourceId: "unreferenced" }],
    } as AirQualityEvidence;
  };
  const before = record("CC-BY-4.0"),
    after = record("CC0-1.0");
  const credits = airQualityCredits([before, before, after], true);
  expect(credits).toHaveLength(2);
  expect(credits.map((c) => c.licensing)).toEqual([
    before.sources[0]?.licensing,
    after.sources[0]?.licensing,
  ]);
  for (const receipt of credits)
    expect(receipt).toMatchObject({
      sourceId: "openaq",
      publisher: { name: "Station" },
      modified: true,
    });
  expect(airQualityCredits([before], false)[0]).not.toHaveProperty("modified");
});
