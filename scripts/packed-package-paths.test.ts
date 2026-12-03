import { describe, expect, it } from "vitest";
import { isPrivatePackagePath } from "./packed-package-paths.mjs";

describe("packed package paths", () => {
  it.each(["provider", "engine", "overlay"])("allows author source in the %s template", (shape) => {
    expect(isPrivatePackagePath(`package/templates/${shape}/src/backend/index.ts.template`)).toBe(
      false,
    );
  });
  it.each([
    "package/src/index.ts",
    "package/dist/src/index.ts",
    "package/other/src/index.ts",
    "package/templates/integration/src/index.ts",
    "package/templates/provider/other/src/index.ts",
    "package/templates/provider/src/node_modules/dep/index.js",
    "package/templates/engine/src/.env.local",
  ])("refuses private content at %s", (path) => {
    expect(isPrivatePackagePath(path)).toBe(true);
  });
  it("allows compiled output", () => {
    expect(isPrivatePackagePath("package/dist/cli.js")).toBe(false);
  });
});
