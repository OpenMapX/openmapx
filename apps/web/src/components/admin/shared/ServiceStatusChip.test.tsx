import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@/test";
import { ServiceStatusChip, statusColor } from "./ServiceStatusChip";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

afterEach(() => {
  cleanup();
});

describe("ServiceStatusChip", () => {
  it("labels an unverified container as a warning", () => {
    render(<ServiceStatusChip status="unverified" />);
    expect(screen.getByText("Unverified")).toBeInTheDocument();
    expect(statusColor("unverified")).toBe("warning");
  });
});
