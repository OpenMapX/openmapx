import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { useContext } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AdminDraftContext, AdminDraftProvider } from "@/lib/admin/AdminDraftProvider";
import { cleanup, createTestQueryClient, fireEvent, nth, render, screen, waitFor } from "@/test";
import { PlatformConfiguration } from "./PlatformConfiguration";
import { PlatformPreviewLifecycle } from "./PlatformPreviewLifecycle";
import type { PlatformScope } from "./platformScope";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const mocks = vi.hoisted(() => ({ get: vi.fn(), preview: vi.fn(), apply: vi.fn(), job: vi.fn() }));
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
  previewAdminPlatformConfiguration: mocks.preview,
  applyAdminPlatformConfiguration: mocks.apply,
  getAdminActivityJob: mocks.job,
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
  releaseSelector: "main",
  defaultRegion: null,
  backupRetentionDays: 30,
  backupRecipients: [],
};
const sources = {
  domain: "host",
  acmeEmail: "host",
  releaseSelector: "host",
  defaultRegion: "host",
  backupRetentionDays: "host",
  backupRecipients: "host",
};
const R1 = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";
const R2 = "age14g25eupeta6p0dk329dnvv9r0ayez2w78w49czy6w52vk2t2juzse76ye9";
// The post-quantum hybrid recipient of the core encryption fixture.
const HYBRID = readFileSync(
  join(
    import.meta.dirname,
    "../../../../../../packages/core/src/services/__tests__/fixtures/portable/fixture-identity-pq.txt",
  ),
  "utf8",
).match(/^# public key: (age1pq1\S+)$/m)?.[1] as string;
const initial = {
  expectedCurrentRevisionId: null,
  configuration: { version: 1 },
  values,
  sources,
};
const confirmations = {
  domain: false,
  dnsTls: false,
  oauth: false,
  passkeys: false,
  alternateLogin: false,
};
const preview = {
  ...initial,
  version: 1,
  actorId: "admin-a",
  previewId: "17aa76e8-0359-43d1-8741-307cebb13b90",
  authPolicyRevision: "a".repeat(64),
  sourceRevision: "17aa76e8-0359-43d1-8741-307cebb13b90",
  affectedServiceIds: ["ops-agent"],
  oldOrigin: "https://maps.example.test",
  newOrigin: "https://maps.example.test",
  originConsumers: {
    routingHost: values.domain,
    corsOrigin: "https://maps.example.test",
    authUrl: "https://maps.example.test",
    passkeyRpId: values.domain,
    passkeyOrigin: "https://maps.example.test",
    webApiUrl: "https://maps.example.test",
    tilesPublicUrl: "https://maps.example.test",
  },
  requiredConfirmation: confirmations,
  warnings: [],
  previewFingerprint: "b".repeat(64),
};
const caches: ReturnType<typeof createTestQueryClient>[] = [];
function mount(scope: PlatformScope = "deployment") {
  const cache = createTestQueryClient();
  caches.push(cache);
  return render(
    <QueryClientProvider client={cache}>
      <PlatformConfiguration scope={scope} />
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  mocks.get.mockResolvedValue({ status: 200, data: { ...initial, pending: [] } });
  mocks.job.mockResolvedValue({
    status: 200,
    data: { id: "original-job", source: "application", status: "running", finishedAt: null },
  });
  mocks.preview.mockResolvedValue({
    status: 200,
    data: { preview, expiresAt: new Date(Date.now() + 600000).toISOString() },
  });
  mocks.apply.mockResolvedValue({ status: 202, data: { ok: true, jobId: "original-job" } });
});
afterEach(() => {
  cleanup();
  caches.splice(0).forEach((c) => {
    c.clear();
  });
});
it("locks host fields until explicit adoption, previews without saving and binds apply to that preview", async () => {
  mount("retention");
  const retention = await screen.findByLabelText("Backup retention (days)");
  expect(retention).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Manage Backup retention (days) in UI" }));
  fireEvent.change(retention, { target: { value: "60" } });
  expect(mocks.apply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  await screen.findByText("Review platform changes");
  expect(nth(mocks.preview.mock.calls, 0)[0]).toMatchObject({
    expectedCurrentRevisionId: null,
    changes: { version: 1, backupRetentionDays: { source: "database", value: 60 } },
  });
  expect(mocks.apply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Apply reviewed changes" }));
  await waitFor(() => expect(mocks.apply).toHaveBeenCalledTimes(1));
  expect(nth(mocks.apply.mock.calls, 0)[0]).toEqual({
    expectedCurrentRevisionId: null,
    previewFingerprint: preview.previewFingerprint,
    confirmations,
  });
  expect(await screen.findByText("Job original-job")).toBeVisible();
});
it("shows the host status commands through the openmapx launcher", async () => {
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Host recovery commands" }));
  expect(screen.getByLabelText("Host status commands")).toHaveValue(
    "openmapx services status\nopenmapx services logs ops-agent --tail 200",
  );
});
it("exposes only the fields owned by retention and refuses a hidden domain change", async () => {
  mocks.preview.mockResolvedValue({
    status: 200,
    data: {
      preview: { ...preview, values: { ...values, domain: "unexpected.example.test" } },
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    },
  });
  mount("retention");
  await screen.findByLabelText("Backup retention (days)");
  expect(screen.queryByLabelText("Domain")).toBeNull();
  expect(screen.queryByLabelText("Release channel")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  await screen.findByText(/Preview unavailable/);
  expect(screen.queryByRole("button", { name: "Apply reviewed changes" })).toBeNull();
});
it("edits backup recipients one per line in the retention scope", async () => {
  const user = userEvent.setup();
  mount("retention");
  const field = await screen.findByLabelText("Backup recipients");
  expect(field.tagName).toBe("TEXTAREA");
  expect(field).toBeDisabled();
  expect(
    screen.getByText(
      /Create a key with `age-keygen -o openmapx-backup-key\.txt` and keep it off this host\./,
    ),
  ).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Manage Backup recipients in UI" }));
  await user.type(field, `${R1}{Enter}`);
  expect(field).toHaveValue(`${R1}\n`);
  await user.type(field, "age1short");
  expect(screen.getByRole("button", { name: "Preview changes" })).toBeDisabled();
  await user.clear(field);
  await user.type(field, `${R1}{Enter}${R2}`);
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  await waitFor(() => expect(mocks.preview).toHaveBeenCalledTimes(1));
  expect(nth(mocks.preview.mock.calls, 0)[0]).toMatchObject({
    changes: { version: 1, backupRecipients: { source: "database", value: [R1, R2] } },
  });
});
it("previews post-quantum recipients and refuses a list that mixes kinds", async () => {
  mount("retention");
  const field = await screen.findByLabelText("Backup recipients");
  fireEvent.click(screen.getByRole("button", { name: "Manage Backup recipients in UI" }));
  fireEvent.change(field, { target: { value: `${HYBRID}\n${R1}` } });
  expect(screen.getByRole("button", { name: "Preview changes" })).toBeDisabled();
  fireEvent.change(field, { target: { value: `${HYBRID}\n${HYBRID}` } });
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  await waitFor(() => expect(mocks.preview).toHaveBeenCalledTimes(1));
  expect(nth(mocks.preview.mock.calls, 0)[0]).toMatchObject({
    changes: { backupRecipients: { source: "database", value: [HYBRID, HYBRID] } },
  });
});
it("shows an adopted recipient list on its own lines", async () => {
  mocks.get.mockResolvedValue({
    status: 200,
    data: {
      ...initial,
      configuration: { version: 1, backupRecipients: { source: "database", value: [R1, R2] } },
      values: { ...values, backupRecipients: [R1, R2] },
      sources: { ...sources, backupRecipients: "database" },
      pending: [],
    },
  });
  mount("retention");
  const field = await screen.findByLabelText("Backup recipients");
  expect(field).toHaveValue(`${R1}\n${R2}`);
  expect(field).toBeEnabled();
});
it("keeps an adopted list of a kind it cannot write while another field changes, but refuses typing one", async () => {
  // A well-formed tag recipient, a type this release does not encrypt to.
  const tag = "age1tag1qv5y6u5hhnssv26swkdtleqf9efh38wzuuxrz4nm5rz75re5t9l2xh5gndj";
  mocks.get.mockResolvedValue({
    status: 200,
    data: {
      ...initial,
      configuration: { version: 1, backupRecipients: { source: "database", value: [tag, R1] } },
      values: { ...values, backupRecipients: [tag, R1] },
      sources: { ...sources, backupRecipients: "database" },
      pending: [],
    },
  });
  mount("retention");
  const field = await screen.findByLabelText("Backup recipients");
  expect(field).toHaveValue(`${tag}\n${R1}`);
  fireEvent.change(field, { target: { value: `${tag}\n${R2}` } });
  expect(screen.getByRole("button", { name: "Preview changes" })).toBeDisabled();
  fireEvent.change(field, { target: { value: `${tag}\n${R1}` } });
  fireEvent.click(screen.getByRole("button", { name: "Manage Backup retention (days) in UI" }));
  fireEvent.change(screen.getByLabelText("Backup retention (days)"), { target: { value: "60" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  await waitFor(() => expect(mocks.preview).toHaveBeenCalledTimes(1));
  expect(nth(mocks.preview.mock.calls, 0)[0]).toMatchObject({
    changes: {
      backupRetentionDays: { source: "database", value: 60 },
      backupRecipients: { source: "database", value: [tag, R1] },
    },
  });
});
it("offers stable, preview, main and an exact selector", async () => {
  const user = userEvent.setup();
  mount("release");
  await user.click(await screen.findByRole("button", { name: "Manage Release channel in UI" }));
  await user.click(screen.getByRole("combobox", { name: "Release channel" }));
  expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
    "stable",
    "preview",
    "main",
    "Exact version or digest",
  ]);
  await user.click(screen.getByRole("option", { name: "stable" }));
  expect(screen.getByRole("combobox", { name: "Release channel" })).toHaveTextContent("stable");
  expect(screen.queryByLabelText("Version or digest")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  await waitFor(() => expect(mocks.preview).toHaveBeenCalledTimes(1));
  expect(nth(mocks.preview.mock.calls, 0)[0]).toMatchObject({
    changes: { releaseSelector: { source: "database", value: "stable" } },
  });
});
it("opens a text field for an exact version or digest, and shows one already saved", async () => {
  const user = userEvent.setup();
  mocks.get.mockResolvedValue({
    status: 200,
    data: {
      ...initial,
      values: { ...values, releaseSelector: "v1.4.0" },
      pending: [],
    },
  });
  mount("release");
  expect(await screen.findByRole("combobox", { name: "Release channel" })).toHaveTextContent(
    "Exact version or digest",
  );
  expect(screen.getByLabelText("Version or digest")).toHaveValue("v1.4.0");
  expect(screen.getByLabelText("Version or digest")).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Manage Release channel in UI" }));
  const exact = screen.getByLabelText("Version or digest");
  await user.clear(exact);
  await user.type(exact, "v1.5.0");
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  await waitFor(() => expect(mocks.preview).toHaveBeenCalledTimes(1));
  expect(nth(mocks.preview.mock.calls, 0)[0]).toMatchObject({
    changes: { releaseSelector: { source: "database", value: "v1.5.0" } },
  });
});
it("does not preview an empty adopted default region", async () => {
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Manage Default region in UI" }));
  expect(screen.getByLabelText("Default region")).toHaveValue("");
  expect(screen.getByRole("button", { name: "Preview changes" })).toBeDisabled();
  expect(mocks.preview).not.toHaveBeenCalled();
});
it("does not start a platform write after leaving during the fresh-baseline read", async () => {
  let resolve!: (value: unknown) => void;
  let reads = 0;
  mocks.get.mockImplementation(() =>
    ++reads === 1
      ? Promise.resolve({ status: 200, data: { ...initial, pending: [] } })
      : new Promise((done) => {
          resolve = done;
        }),
  );
  const view = mount("retention");
  fireEvent.click(await screen.findByRole("button", { name: "Preview changes" }));
  await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
  view.unmount();
  resolve({ status: 200, data: { ...initial, pending: [] } });
  await new Promise((done) => setTimeout(done, 0));
  expect(mocks.preview).not.toHaveBeenCalled();
});
it("reuses the same apply intent after an unconfirmed transport outcome", async () => {
  mocks.apply.mockRejectedValueOnce(Error("offline"));
  mount();
  await screen.findByLabelText("Domain");
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  fireEvent.click(await screen.findByRole("button", { name: "Apply reviewed changes" }));
  await screen.findByText(/Apply was not confirmed/);
  fireEvent.click(screen.getByRole("button", { name: "Apply reviewed changes" }));
  await waitFor(() => expect(mocks.apply).toHaveBeenCalledTimes(2));
  const headers = nth(mocks.apply.mock.calls, 0)[1] as Record<string, unknown>;
  expect(headers["idempotency-key"]).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );
  expect(nth(mocks.apply.mock.calls, 0)[1]).toEqual(nth(mocks.apply.mock.calls, 1)[1]);
});
it("copies the fresh full baseline before overlaying a retention edit", async () => {
  const fresh = {
    ...initial,
    pending: [],
    configuration: { version: 1, domain: { source: "database", value: "fresh.example.test" } },
    values: { ...values, domain: "fresh.example.test" },
    sources: { ...sources, domain: "database" },
  };
  let reads = 0;
  mocks.get.mockImplementation(async () => ({
    status: 200,
    data: ++reads === 1 ? { ...initial, pending: [] } : fresh,
  }));
  mocks.preview.mockResolvedValue({
    status: 200,
    data: {
      preview: {
        ...preview,
        ...fresh,
        configuration: {
          ...fresh.configuration,
          backupRetentionDays: { source: "database", value: 60 },
        },
        oldOrigin: "https://fresh.example.test",
        newOrigin: "https://fresh.example.test",
      },
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    },
  });
  mount("retention");
  fireEvent.click(
    await screen.findByRole("button", { name: "Manage Backup retention (days) in UI" }),
  );
  fireEvent.change(screen.getByLabelText("Backup retention (days)"), { target: { value: "60" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  await screen.findByText("Review platform changes");
  expect((nth(mocks.preview.mock.calls, 0)[0] as { changes: unknown }).changes).toEqual({
    ...fresh.configuration,
    backupRetentionDays: { source: "database", value: 60 },
  });
});
it("invalidates a preview on edit and preserves the draft on conflict", async () => {
  mocks.preview.mockResolvedValue({ status: 409, data: { error: "changed" } });
  mount();
  await screen.findByLabelText("Domain");
  fireEvent.click(screen.getByRole("button", { name: "Manage Domain in UI" }));
  fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "new.example.test" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  expect(await screen.findByText(/Preview unavailable/)).toBeVisible();
  expect(screen.getByLabelText("Domain")).toHaveValue("new.example.test");
  mocks.preview.mockResolvedValue({
    status: 200,
    data: { preview, expiresAt: new Date(Date.now() + 600000).toISOString() },
  });
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  await screen.findByText("Review platform changes");
  fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "other.example.test" } });
  expect(screen.queryByRole("button", { name: "Apply reviewed changes" })).toBeNull();
  expect(mocks.apply).not.toHaveBeenCalled();
});
it("reconnects to pending work and does not offer another apply", async () => {
  mocks.get.mockResolvedValue({
    status: 200,
    data: { ...initial, pending: [{ jobId: "retained-job", status: "running" }] },
  });
  mount();
  expect(await screen.findByText("Job retained-job")).toBeVisible();
  expect(screen.getByRole("button", { name: "Preview changes" })).toBeDisabled();
});

it("requires all origin acknowledgments and the exact preview sign-in proof", async () => {
  mocks.preview.mockResolvedValue({
    status: 200,
    data: {
      preview: {
        ...preview,
        requiredConfirmation: {
          domain: true,
          dnsTls: true,
          oauth: true,
          passkeys: true,
          alternateLogin: true,
        },
        newOrigin: "https://new.example.test",
      },
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    },
  });
  mount();
  await screen.findByLabelText("Domain");
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  const apply = await screen.findByRole("button", { name: "Apply reviewed changes" });
  expect(apply).toBeDisabled();
  for (const checkbox of screen.getAllByRole("checkbox")) fireEvent.click(checkbox);
  expect(apply).toBeDisabled();
  expect(screen.getByRole("link", { name: "Open reviewed admin address" })).toHaveAttribute(
    "href",
    "https://new.example.test/admin",
  );
  expect(mocks.apply).not.toHaveBeenCalled();
});
it("cannot apply an expired preview", async () => {
  mocks.preview.mockResolvedValue({
    status: 200,
    data: { preview, expiresAt: new Date(Date.now() - 1000).toISOString() },
  });
  mount();
  await screen.findByLabelText("Domain");
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  expect(await screen.findByText(/This preview expired/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Apply reviewed changes" })).toBeDisabled();
});

it("retains the exact unexpired actor-bound preview across the alternate-login return", async () => {
  mount();
  await screen.findByLabelText("Domain");
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
  await screen.findByText("Review platform changes");
  cleanup();
  mount();
  expect(await screen.findByText("Review platform changes")).toBeVisible();
  expect(mocks.preview).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  "clears retained platform previews on global discard while the form is hidden=%s",
  async (hide) => {
    function Discard() {
      const store = useContext(AdminDraftContext);
      return (
        <button type="button" onClick={() => store?.discard()}>
          Discard all
        </button>
      );
    }
    const cache = createTestQueryClient();
    caches.push(cache);
    const tree = (show: boolean) => (
      <QueryClientProvider client={cache}>
        <AdminDraftProvider>
          <PlatformPreviewLifecycle apiUrl="http://admin.test" actorId="admin-a" />
          <Discard />
          {show && <PlatformConfiguration scope="retention" />}
        </AdminDraftProvider>
      </QueryClientProvider>
    );
    const view = render(tree(true));
    fireEvent.click(await screen.findByRole("button", { name: "Preview changes" }));
    await screen.findByText("Review platform changes");
    const key = "openmapx:admin:platform-preview:http://admin.test:admin-a:retention";
    expect(sessionStorage.getItem(key)).not.toBeNull();
    if (hide) view.rerender(tree(false));
    fireEvent.click(screen.getByRole("button", { name: "Discard all" }));
    expect(sessionStorage.getItem(key)).toBeNull();
    if (hide) view.rerender(tree(true));
    expect(screen.queryByRole("button", { name: "Apply reviewed changes" })).toBeNull();
  },
);
it("does not revive a preview that arrives after global discard", async () => {
  let resolve!: (value: unknown) => void;
  mocks.preview.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  function Discard() {
    const store = useContext(AdminDraftContext);
    return (
      <button type="button" onClick={() => store?.discard()}>
        Discard all
      </button>
    );
  }
  const cache = createTestQueryClient();
  caches.push(cache);
  render(
    <QueryClientProvider client={cache}>
      <AdminDraftProvider>
        <Discard />
        <PlatformConfiguration scope="retention" />
      </AdminDraftProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Preview changes" }));
  await waitFor(() => expect(mocks.preview).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Discard all" }));
  resolve({
    status: 200,
    data: { preview, expiresAt: new Date(Date.now() + 600000).toISOString() },
  });
  await new Promise((done) => setTimeout(done, 0));
  expect(screen.queryByRole("button", { name: "Apply reviewed changes" })).toBeNull();
  expect(
    sessionStorage.getItem("openmapx:admin:platform-preview:http://admin.test:admin-a:retention"),
  ).toBeNull();
});
