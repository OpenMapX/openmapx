// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryWrapper, render, screen, userEvent, waitFor } from "@/test";
import { AdminOperationCard } from "../AdminOperationCard";
import type { AdminOperationContract } from "../adminOperationsApi";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://api.test" }),
}));

import { AdminJobEffectsProvider } from "@/lib/admin/adminJobEffects";

function wrapper() {
  const Query = createQueryWrapper();
  return ({ children }: { children: React.ReactNode }) => (
    <Query>
      <AdminJobEffectsProvider>{children}</AdminJobEffectsProvider>
    </Query>
  );
}
const responses: unknown[] = [];
const fetchCalls: Array<[string, RequestInit | undefined]> = [];
vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
  fetchCalls.push([url, init]);
  if (url.includes("/jobs/"))
    return Response.json({ error: "Observation fixture" }, { status: 500 });
  return responses.shift();
});

const updateContract: AdminOperationContract = {
  id: "update",
  version: 2,
  group: "osm",
  title: "Refresh source data",
  description: "Refreshes OSM data.",
  risk: "normal",
  fields: [
    { name: "region", label: "Region", kind: "text", placeholder: "e.g. europe/germany" },
    { name: "failFast", label: "Fail fast", kind: "boolean" },
  ],
  defaults: { region: "", failFast: false },
};

const cleanContract: AdminOperationContract = {
  id: "clean",
  version: 1,
  group: "osm",
  title: "Cleanup Data",
  description: "Removes data files.",
  risk: "destructive",
  confirmation: { title: "Confirm data cleanup", message: "This removes local data files." },
  fields: [{ name: "target", label: "Target", kind: "text", required: true }],
  defaults: { target: "all" },
};

function jsonResponse(status: number, body: unknown) {
  return Response.json(body, { status });
}

afterEach(() => {
  responses.length = 0;
  fetchCalls.length = 0;
});

const update = {
  version: 1,
  digest: "a".repeat(64),
  confirmationToken: `1800000000000.${"c".repeat(32)}.${"d".repeat(64)}`,
  revisionId: `cfg1_${"b".repeat(43)}`,
  steps: ["osm"],
  builds: ["osrm"],
  countries: [],
  region: "europe/germany",
  links: [],
  enabled: ["osrm"],
  followUp: [],
};
describe("AdminOperationCard", () => {
  it("previews the server effect, then queues on confirm", async () => {
    responses.push(
      jsonResponse(200, {
        ok: true,
        input: { region: "europe/germany", failFast: true },
        preview: ["Download OSM for europe/germany"],
        update,
        risk: "normal",
      }),
      jsonResponse(200, { ok: true, jobId: "job-9" }),
    );
    const onQueued = vi.fn();
    const onError = vi.fn();
    render(
      <AdminOperationCard
        apiUrl="http://api.test"
        operation={updateContract}
        onQueued={onQueued}
        onError={onError}
      />,
      { wrapper: wrapper() },
    );

    await userEvent.type(screen.getByLabelText("Region"), "europe/germany");
    await userEvent.click(screen.getByLabelText("Fail fast"));
    await userEvent.click(screen.getByRole("button", { name: "Preview refresh" }));

    expect(await screen.findByText("Download OSM for europe/germany")).toBeTruthy();
    expect(screen.getByText(/Pending builds on the host: osrm/)).toBeTruthy();
    expect(screen.getByText("Operation ID: update")).toBeVisible();
    expect(screen.getByText(/Applied revision: cfg1_/)).toBeVisible();
    expect(screen.queryByText(update.confirmationToken)).toBeNull();
    expect(fetchCalls[0]?.[0]).toBe("http://api.test/api/admin/operations/update/preview");
    expect(JSON.parse(String(fetchCalls[0]?.[1]?.body))).toEqual({
      region: "europe/germany",
      failFast: true,
    });

    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(onQueued).toHaveBeenCalledWith("job-9", updateContract));
    expect(fetchCalls[1]?.[0]).toBe("http://api.test/api/admin/operations/update/run");
    expect(JSON.parse(String(fetchCalls[1]?.[1]?.body))).toEqual({
      region: "europe/germany",
      failFast: true,
      previewDigest: update.digest,
      confirmationToken: update.confirmationToken,
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    [
      { ...update, steps: [], builds: [], enabled: [], region: null },
      /require no source downloads/,
    ],
    [undefined, /preview is incompatible/],
  ] as const)("does not confirm unavailable or empty work", async (plan, notice) => {
    responses.push(
      jsonResponse(200, { ok: true, input: {}, preview: [], risk: "normal", update: plan }),
    );
    render(
      <AdminOperationCard
        apiUrl="http://api.test"
        operation={updateContract}
        onQueued={vi.fn()}
        onError={vi.fn()}
      />,
      { wrapper: wrapper() },
    );
    await userEvent.click(screen.getByRole("button", { name: "Preview refresh" }));
    expect(await screen.findByText(notice)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    expect(screen.queryByText(/Pending builds/)).toBeNull();
    expect(fetchCalls).toHaveLength(1);
  });

  it("requires another preview after a stale confirmation", async () => {
    responses.push(
      jsonResponse(200, {
        ok: true,
        input: {},
        preview: [],
        risk: "normal",
        update: { ...update, enabled: ["valhalla"], builds: [], followUp: ["activate-valhalla"] },
      }),
      jsonResponse(409, { error: "The refresh plan changed." }),
    );
    render(
      <AdminOperationCard
        apiUrl="http://api.test"
        operation={updateContract}
        onQueued={vi.fn()}
        onError={vi.fn()}
      />,
      { wrapper: wrapper() },
    );
    await userEvent.click(screen.getByRole("button", { name: "Preview refresh" }));
    expect(await screen.findByText(/Valhalla activation requires separate approval/)).toBeTruthy();
    expect(screen.queryByText(/Pending builds/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("The refresh plan changed.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm" }).hasAttribute("disabled")).toBe(true);
  });

  it("shows server validation issues on the offending field", async () => {
    responses.push(
      jsonResponse(400, {
        error: "region: Use lowercase path segments",
        issues: [{ path: "region", message: "Use lowercase path segments" }],
      }),
    );
    const onError = vi.fn();
    render(
      <AdminOperationCard
        apiUrl="http://api.test"
        operation={updateContract}
        onQueued={vi.fn()}
        onError={onError}
      />,
      { wrapper: wrapper() },
    );
    await userEvent.type(screen.getByLabelText("Region"), "Europe");
    await userEvent.click(screen.getByRole("button", { name: "Preview refresh" }));
    expect(await screen.findByText("Use lowercase path segments")).toBeTruthy();
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows the confirmation warning for destructive operations", async () => {
    responses.push(
      jsonResponse(200, {
        ok: true,
        input: { target: "all" },
        preview: ["Remove local data files for target all"],
        risk: "destructive",
        confirmation: cleanContract.confirmation,
      }),
    );
    render(
      <AdminOperationCard
        apiUrl="http://api.test"
        operation={cleanContract}
        onQueued={vi.fn()}
        onError={vi.fn()}
      />,
      { wrapper: wrapper() },
    );
    await userEvent.click(screen.getByRole("button", { name: "Queue Cleanup Data" }));
    expect(await screen.findByText("Confirm data cleanup")).toBeTruthy();
    expect(JSON.parse(String(fetchCalls[0]?.[1]?.body))).toEqual({ target: "all" });
    expect(screen.getByText("This removes local data files.")).toBeTruthy();
    expect(screen.getByText(/^Remove local data files for every data type\./)).toBeTruthy();
  });

  it("disables queueing while a required field is blank", async () => {
    render(
      <AdminOperationCard
        apiUrl="http://api.test"
        operation={cleanContract}
        onQueued={vi.fn()}
        onError={vi.fn()}
      />,
      { wrapper: wrapper() },
    );
    const button = screen.getByRole("button", { name: "Queue Cleanup Data" });
    expect(button.hasAttribute("disabled")).toBe(false);
    await userEvent.clear(screen.getByLabelText(/Target/));
    expect(button.hasAttribute("disabled")).toBe(true);
  });
});

it("reuses the confirmation after an unconfirmed submission", async () => {
  responses.push(
    jsonResponse(200, { ok: true, input: {}, preview: [], risk: "normal", update }),
    jsonResponse(502, { error: "Gateway error" }),
    jsonResponse(200, { ok: true, jobId: "retained" }),
  );
  const queued = vi.fn();
  render(
    <AdminOperationCard
      apiUrl="http://api.test"
      operation={updateContract}
      onQueued={queued}
      onError={vi.fn()}
    />,
    { wrapper: wrapper() },
  );
  await userEvent.click(screen.getByRole("button", { name: "Preview refresh" }));
  await userEvent.click(await screen.findByRole("button", { name: "Confirm" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Confirm" }).hasAttribute("disabled")).toBe(false),
  );
  await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(queued).toHaveBeenCalledWith("retained", updateContract));
  expect(fetchCalls[2]?.[1]?.body).toEqual(fetchCalls[1]?.[1]?.body);
});
