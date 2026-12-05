import type { Options } from "tsup";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import config from "../tsup.config";

// The declaration build checks every entry in one TypeScript program and emits
// each entry when the bundler happens to load it. Without stable ordering, the
// checker orders union members and inferred enum keys by when it first created
// each literal type, so the packed declarations, whose hash consumers pin,
// differ between builds of the same source.
describe("declaration build", () => {
  it("orders types independently of the order the entries are emitted in", () => {
    const { dts } = config as Options;
    expect(dts).toMatchObject({ compilerOptions: { stableTypeOrdering: true } });
    const { compilerOptions } = dts as { compilerOptions: object };
    expect(ts.convertCompilerOptionsFromJson(compilerOptions, ".").errors).toEqual([]);
  });
});
