import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const status = vi.hoisted(() => ({ data: undefined as Record<string, unknown> | undefined }));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQuery: (options: { queryKey: unknown[] }) => ({
    data: options.queryKey[1] === "system" ? status.data : undefined,
  }),
}));
vi.mock("@/components/admin/activity/activityQueries", () => ({
  useActivityClient: () => ({ client: {}, apiUrl: "http://api.test" }),
}));
vi.mock("@/components/admin/settings/PlatformConfiguration", () => ({
  PlatformConfiguration: ({ scope }: { scope: string }) => <section>{`channel ${scope}`}</section>,
}));
vi.mock("@/components/admin/system/SystemMaintenance", () => ({
  SystemMaintenance: () => <section>maintenance</section>,
}));

const Page = (await import("./page")).default;

const update = (open: boolean) => ({
  updateId: "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f",
  fromRelease: "1.0.0",
  toRelease: "1.1.0",
  outcome: open ? "partial" : "committed",
  phase: "soaking",
  open,
  failedService: null,
  message: null,
  backup: null,
});

afterEach(() => {
  cleanup();
  status.data = undefined;
});

describe("the Updates page", () => {
  it("shows the channel select before the status is known and when no update is open", () => {
    const view = render(<Page />);
    expect(screen.getByText("channel release")).toBeVisible();
    view.unmount();
    status.data = { update: update(false) };
    render(<Page />);
    expect(screen.getByText("channel release")).toBeVisible();
    expect(screen.getByText("maintenance")).toBeVisible();
  });

  it("hides the channel select while an update is open", () => {
    status.data = { update: update(true) };
    render(<Page />);
    expect(screen.queryByText("channel release")).toBeNull();
    expect(screen.getByText("maintenance")).toBeVisible();
  });
});
