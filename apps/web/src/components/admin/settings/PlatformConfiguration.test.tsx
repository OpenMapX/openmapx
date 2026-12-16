import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, createTestQueryClient, render, screen } from "@/test";
import { PlatformConfiguration } from "./PlatformConfiguration";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const mocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@openmapx/core", async () => ({
  ...(await vi.importActual<typeof import("@openmapx/core")>("@openmapx/core")),
  authClient: {
    useSession: () => ({ data: { user: { id: "admin-a", role: "admin" } } }),
    admin: {},
  },
}));
vi.mock("@openmapx/core/api-admin-sdk", async () => ({
  ...(await vi.importActual<typeof import("@openmapx/core/api-admin-sdk")>(
    "@openmapx/core/api-admin-sdk",
  )),
  getAdminPlatformConfiguration: mocks.get,
}));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));
vi.mock("../activity/JobDetail", () => ({
  JobDetail: ({ jobId }: { jobId: string }) => <div>Job {jobId}</div>,
}));
const values = {
  domain: "maps.example.test",
  acmeEmail: "admin@example.test",
  defaultRegion: null,
};
afterEach(cleanup);
it("names the host inputs and commands without offering deployment writes", async () => {
  mocks.get.mockResolvedValue({ status: 200, data: { values } });
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <PlatformConfiguration />
    </QueryClientProvider>,
  );
  expect(await screen.findByText(values.domain)).toBeTruthy();
  expect(screen.getByText(values.acmeEmail)).toBeTruthy();
  for (const name of [
    "DOMAIN",
    "ACME_EMAIL",
    "OPENMAPX_REGION",
    "infra/docker/.env",
    "openmapx compose render",
    "openmapx system converge",
  ])
    expect(document.body.textContent).toContain(name);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});
