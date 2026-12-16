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
