import { describe, expect, it } from "vitest";
import { checkIntegrationMessages, MESSAGE_FILE_MAX_DEPTH } from "./messages";

function nested(depth: number): unknown {
  let value: unknown = "leaf";
  for (let level = 0; level < depth; level++) value = { k: value };
  return value;
}

describe("integration message files", () => {
  it("accepts an object of strings and nested objects of strings", () => {
    const parsed = JSON.parse(
      '{"title":"Quakes","legend":{"strong":"Strong","scale":{"m5":"M5"}}}',
    );
    expect(checkIntegrationMessages(parsed)).toEqual({ ok: true, messages: parsed });
    expect(checkIntegrationMessages({})).toEqual({ ok: true, messages: {} });
  });

  it("accepts nesting up to the limit and refuses one level more", () => {
    expect(MESSAGE_FILE_MAX_DEPTH).toBe(8);
    expect(checkIntegrationMessages(nested(8)).ok).toBe(true);
    expect(checkIntegrationMessages(nested(9))).toEqual({
      ok: false,
      reason: "nested deeper than 8 levels",
    });
  });

  it("walks a very deep file without exhausting the stack", () => {
    expect(checkIntegrationMessages(nested(100_000))).toEqual({
      ok: false,
      reason: "nested deeper than 8 levels",
    });
  });

  it("refuses a value that is not a JSON object", () => {
    for (const parsed of [[], "text", 1, null, true, undefined])
      expect(checkIntegrationMessages(parsed), String(parsed)).toEqual({
        ok: false,
        reason: "not a JSON object",
      });
  });

  it("refuses a leaf that is not a string", () => {
    for (const leaf of [1, true, null, ["a"]])
      expect(checkIntegrationMessages({ legend: { strong: leaf } }), String(leaf)).toEqual({
        ok: false,
        reason: 'the value at "legend.strong" is not a string',
      });
  });

  it("refuses a key that contains a dot", () => {
    expect(checkIntegrationMessages({ legend: { "a.b": "x" } })).toEqual({
      ok: false,
      reason: 'the key "legend.a.b" contains a dot',
    });
  });

  it("refuses the names that reach an object's prototype", () => {
    for (const name of ["__proto__", "constructor", "prototype"])
      expect(checkIntegrationMessages(JSON.parse(`{"legend":{"${name}":"x"}}`)), name).toEqual({
        ok: false,
        reason: `the key "legend.${name}" is reserved`,
      });
  });
});
