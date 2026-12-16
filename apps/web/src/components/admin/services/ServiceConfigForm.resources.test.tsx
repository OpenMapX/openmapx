import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@/test";
import { ServiceConfigForm } from "./ServiceConfigForm";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

afterEach(cleanup);
it("shows each setting read-only with its value, source and host variable", () => {
  render(
    <ServiceConfigForm
      serviceId="redis"
      schema={{
        type: "object",
        properties: {
          OPENMAPX_MEMORY_MIB: { type: "integer", title: "Container memory" },
          WORKERS: { type: "integer", title: "Workers" },
          TOKEN: { type: "string", title: "Token", "x-openmapx-secret": true },
        },
      }}
      resolvedConfig={{
        OPENMAPX_MEMORY_MIB: { value: 4096, source: "env" },
        WORKERS: { value: "", source: "default" },
      }}
      envPrefix="SERVICE_REDIS_"
    />,
  );
  expect(screen.getByText("Container memory")).toBeVisible();
  expect(screen.getByText("4096")).toBeVisible();
  expect(screen.getByText("SERVICE_REDIS_OPENMAPX_MEMORY_MIB")).toBeVisible();
  expect(screen.getByText("SERVICE_REDIS_WORKERS")).toBeVisible();
  expect(screen.getByText("Not set")).toBeVisible();
  expect(screen.getByText("openmapx services start redis")).toBeVisible();
  expect(screen.queryByText("Token")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("spinbutton")).toBeNull();
});

it("withholds a host value, names the variable in effect, keeps descriptions and the Overpass grant", () => {
  render(
    <ServiceConfigForm
      serviceId="motis"
      schema={{
        type: "object",
        properties: {
          OPENMAPX_MEMORY_MIB: {
            type: "integer",
            title: "Container memory",
            default: 2048,
            description: "Import-time setting.",
          },
          OVERPASS_URL: { type: "string", title: "Overpass URL" },
        },
      }}
      resolvedConfig={{
        OPENMAPX_MEMORY_MIB: { value: null, source: "env" },
        OVERPASS_URL: { value: "http://overpass:80/api", source: "env" },
      }}
      ownership={{
        OPENMAPX_MEMORY_MIB: {
          source: "env",
          secret: false,
          writable: false,
          adoption: "host_action_required",
          reason: "host_environment",
          envVar: "MOTIS_SLOT_MEMORY",
        },
        OVERPASS_URL: {
          source: "env",
          secret: false,
          writable: false,
          adoption: "host_action_required",
          reason: "managed_workflow",
        },
      }}
      envPrefix="SERVICE_MOTIS_"
    />,
  );
  expect(screen.getByText("Set on the host, not shown here")).toBeVisible();
  expect(screen.queryByText("2048")).toBeNull();
  expect(screen.getByText("MOTIS_SLOT_MEMORY")).toBeVisible();
  expect(screen.queryByText("SERVICE_MOTIS_OPENMAPX_MEMORY_MIB")).toBeNull();
  expect(screen.getByText("Import-time setting.")).toBeVisible();
  expect(screen.getByText("http://overpass:80/api")).toBeVisible();
  expect(screen.getByText(/The Overpass grant sets this value/)).toBeVisible();
});

it("names the converge for Data Manager, since a start leaves it running", () => {
  render(
    <ServiceConfigForm
      serviceId="data-manager"
      schema={{ type: "object", properties: { WORKERS: { type: "integer", title: "Workers" } } }}
      resolvedConfig={{}}
      envPrefix="SERVICE_DATA_MANAGER_"
    />,
  );
  expect(screen.getByText("openmapx services start data-manager")).toBeVisible();
  expect(screen.getByText("openmapx system converge")).toBeVisible();
});
