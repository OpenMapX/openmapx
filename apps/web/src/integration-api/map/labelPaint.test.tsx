import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { labelPaint, useDarkMap } from "./labelPaint";

const scheme = vi.hoisted(() => ({ mode: "light", systemMode: "light" }));
vi.mock("@mui/material/styles", () => ({ useColorScheme: () => scheme }));

describe("useDarkMap", () => {
  it.each([
    ["dark", "light", true],
    ["light", "dark", false],
    ["system", "dark", true],
    ["system", "light", false],
  ])("follows mode %s with the system on %s", (mode, systemMode, dark) => {
    Object.assign(scheme, { mode, systemMode });
    expect(renderHook(() => useDarkMap()).result.current).toBe(dark);
  });
});

describe("labelPaint", () => {
  it("puts a light halo under dark text, and a dark one under light text", () => {
    expect(labelPaint(false)).toMatchObject({
      "text-color": "#333333",
      "text-halo-color": "#FFFFFF",
    });
    expect(labelPaint(true)).toMatchObject({
      "text-color": "#E8EAED",
      "text-halo-color": "rgba(11, 15, 20, 0.85)",
    });
  });
});
