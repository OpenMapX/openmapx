import { expect, it } from "vitest";
import { collectOsmListValues, hasMatchingOsmListValue, osmListValues } from "./osmValues";

it.each(["__proto__", "constructor"])("treats %s as an unknown tag kind", (kind) => {
  const values = new Set<string>();
  collectOsmListValues(kind, "Coffee", values);
  expect(values).toEqual(new Set(["coffee"]));
  expect(osmListValues(kind, "Coffee")).toEqual(["coffee"]);
  expect(hasMatchingOsmListValue(kind, "Coffee", values)).toBe(true);
});
