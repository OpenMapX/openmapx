import { expect, it } from "vitest";
import manifest from "../manifest.json";
import de from "../strings/de.json";
import en from "../strings/en.json";

it("identifies journey data in both MOTIS deployments", () => {
  for (const id of ["motis", "transitous"] as const) {
    expect(manifest.dataSources.find((source) => source.sourceId === id)?.personalData).toBe(true);
    const english = en.dataSources[id].dataSent;
    const german = de.dataSources[id].dataSent;
    for (const word of ["wheelchair", "bicycle", "legs"]) expect(english).toContain(word);
    for (const word of ["Rollstuhl", "Fahrrad", "Abschnitte"]) expect(german).toContain(word);
  }
});
