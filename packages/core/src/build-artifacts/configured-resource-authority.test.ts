import { expect, it } from "vitest";
import { loadConfiguredResourceAuthority } from "./configured-resource-authority";

const allowed = (env: Record<string, string>) => {
  const { regions, countries } = loadConfiguredResourceAuthority(env as NodeJS.ProcessEnv);
  return { regions: [...regions], countries: [...countries] };
};

it("follows the region of the instance until the operator sets a list", () => {
  expect(allowed({ OPENMAPX_REGION: "europe/monaco" })).toEqual({
    regions: ["europe/monaco"],
    countries: ["DE"],
  });
  expect(allowed({ OPENMAPX_REGION: "" }).regions).toEqual(["europe/germany"]);
  expect(
    allowed({ OPENMAPX_REGION: "europe/monaco", OPENMAPX_ALLOWED_REGIONS: "" }).regions,
  ).toEqual([]);
  expect(
    allowed({ OPENMAPX_REGION: "europe/monaco", OPENMAPX_ALLOWED_REGIONS: "europe/france" })
      .regions,
  ).toEqual(["europe/france"]);
});

it("names the setting it cannot read", () => {
  expect(() => allowed({ OPENMAPX_ALLOWED_COUNTRIES: "fr" })).toThrow("OPENMAPX_ALLOWED_COUNTRIES");
});
