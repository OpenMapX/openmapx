import { expect, it, vi } from "vitest";

const permanentRedirect = vi.hoisted(() =>
  vi.fn((path: string): never => {
    throw new Error(`redirect ${path}`);
  }),
);
vi.mock("next/navigation", () => ({ permanentRedirect }));

const Page = (await import("./page")).default;

it("sends the former Diagnostics address to the Health page", () => {
  expect(() => Page()).toThrow("redirect /admin/system/health");
  expect(permanentRedirect).toHaveBeenCalledWith("/admin/system/health");
});
