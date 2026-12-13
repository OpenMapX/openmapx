import { describe, expect, it } from "vitest";
import { releaseRootHeld } from "./host-release-admission";

describe("host release activity before an update record exists", () => {
  it.each(["release.apply", "release.finish", "release.revert"])(
    "blocks backup and maintenance admission during %s",
    (ownerKind) => {
      expect(releaseRootHeld({ list: () => [{ ownerKind, children: [] }] })).toBe(true);
    },
  );
  it("does not reserve release admission for ordinary host operations", () => {
    expect(releaseRootHeld({ list: () => [{ ownerKind: "services.start" }] })).toBe(false);
  });
});
