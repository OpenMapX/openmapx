import { en } from "@openmapx/i18n";
import { usePathname } from "next/navigation";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import SystemLayout from "@/app/admin/(full-admin)/system/layout";
import {
  act,
  cleanup,
  createQueryWrapper,
  createTestQueryClient,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test";
import { adminTestHistory } from "@/test/adminNavigation";
import { AdminLayout } from "../AdminLayout";
import { job } from "../activity/__tests__/fixtures";
import { SystemMaintenance } from "./SystemMaintenance";

vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://api.test" }),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("keeps following a check when Activity disposes the System route, and shows its result on return", async () => {
  adminTestHistory.reset("/admin/system/updates");
  let finished = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") return Response.json({ ok: true, jobId: "check-job" });
    if (String(input).includes("/jobs/"))
      return Response.json(
        job({ id: "check-job", status: finished ? "succeeded" : "running", error: null }),
      );
    return Response.json({
      deployment: {
        dockerAvailable: true,
        composeRendered: true,
        hostControlConfigured: true,
        maintenanceReady: true,
      },
      release: finished
        ? {
            currentReleaseId: "old",
            availableReleaseId: "release",
            availableDigest: "a".repeat(64),
          }
        : { currentReleaseId: "old" },
      images: [],
    });
  });
  function Harness() {
    const path = usePathname();
    return (
      <NextIntlClientProvider locale="en" messages={en}>
        <AdminLayout
          user={{ id: "admin", name: "Admin", email: "admin@example.test", role: "admin" }}
          selfHosted
        >
          {path.startsWith("/admin/system") ? (
            <SystemLayout>
              <SystemMaintenance />
            </SystemLayout>
          ) : (
            <div>Activity</div>
          )}
        </AdminLayout>
      </NextIntlClientProvider>
    );
  }
  const client = createTestQueryClient();
  render(<Harness />, { wrapper: createQueryWrapper(client) });
  await waitFor(() => expect(screen.getByRole("button", { name: "Check now" })).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: "Check now" }));
  await screen.findByText("running");
  act(() => adminTestHistory.push("/admin/activity"));
  act(() => adminTestHistory.push("/admin/system/updates"));
  // The check is still followed after the route came back.
  expect(await screen.findByRole("button", { name: "Check now" })).toBeDisabled();
  expect(screen.getByRole("link", { name: /View job/ })).toHaveAttribute(
    "href",
    expect.stringContaining("job=check-job"),
  );
  finished = true;
  await act(() => client.invalidateQueries({ queryKey: ["admin", "jobs", "detail"] }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Check now" })).not.toBeDisabled());
  expect(await screen.findByRole("region", { name: "Apply release on the host" })).toBeVisible();
  client.clear();
});
