import { describe, expect, it } from "vitest";
import { apiRunsBackgroundWork } from "../background-work";

describe("apiRunsBackgroundWork", () => {
  it.each([undefined, "", " ", "0"])("runs the background work for %j", (value) => {
    expect(apiRunsBackgroundWork({ OPENMAPX_API_SERVE_ONLY: value })).toBe(true);
  });

  it("serves requests only for 1", () => {
    expect(apiRunsBackgroundWork({ OPENMAPX_API_SERVE_ONLY: " 1 " })).toBe(false);
  });

  it.each(["true", "yes", "on", "off", "2"])("refuses the start for %j", (value) => {
    expect(() => apiRunsBackgroundWork({ OPENMAPX_API_SERVE_ONLY: value })).toThrow(
      /OPENMAPX_API_SERVE_ONLY must be 1/,
    );
  });
});
