import type { Options } from "tsup";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Imported by a computed specifier so that the package type check, which has no
// Node types and no declarations for the build scripts the configuration
// imports, does not compile the configuration itself.
const configModule = "../../tsup.config";

// The declaration build checks every entry in one TypeScript program and emits
// each entry when the bundler happens to load it. Without stable ordering, the
// checker orders union members and inferred object keys by when it first
// created each type, so the packed declarations, whose hash consumers pin,
// could differ between builds of the same source.
describe("declaration build", () => {
  it("orders types independently of the order the entries are emitted in", async () => {
    const { dts } = (await import(configModule)).default as Options;
    expect(dts).toMatchObject({ compilerOptions: { stableTypeOrdering: true } });
    const { compilerOptions } = dts as { compilerOptions: object };
    expect(ts.convertCompilerOptionsFromJson(compilerOptions, ".").errors).toEqual([]);
  });
});
