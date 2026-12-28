// @vitest-environment node
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminLayout } from "@/components/admin/AdminLayout";
import { AdminSignInRequired } from "@/components/admin/AdminSignInRequired";
import AdminRootLayout from "./layout";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("next-intl/server", () => ({
  getMessages: async () => ({ adminShared: {}, common: {} }),
}));

const request = new AsyncLocalStorage<string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ toString: () => request.getStore() ?? "" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("@/components/admin/AdminLayout", () => ({ AdminLayout: () => null }));
vi.mock("@/components/admin/AdminSignInRequired", () => ({ AdminSignInRequired: () => null }));
vi.mock("@openmapx/core/server-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/server-api")>()),
  serverApiUrl: () => "http://server.test",
}));
afterEach(() => {
  vi.unstubAllGlobals();
});
describe("admin layout deployment boundary", () => {
  it("retains unknown deployment for an authenticated full admin during an outage", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      new URL(url).pathname === "/api/me"
        ? Response.json({ user: { name: "Admin", email: "admin@example.test", role: "admin" } })
        : Response.json({ error: "unavailable" }, { status: 503 }),
    );
    const rendered = await request.run("session=admin", () =>
      AdminRootLayout({ children: "child" }),
    );
    // The admin layout sends only admin copy; the public catalogue is already on the page.
    expect(rendered.props.messages).toEqual({ adminShared: {} });
    expect(rendered.props.children.props.selfHosted).toBeNull();
  });
  it.each([
    ["the sign-in page while the second factor is missing", { code: "TWO_FACTOR_REQUIRED" }],
    ["the pages after any other refusal", {}],
  ])("shows an administrator %s", async (_shown, refusal) => {
    vi.stubGlobal("fetch", async (url: string) =>
      new URL(url).pathname === "/api/me"
        ? Response.json({ user: { name: "Admin", email: "admin@example.test", role: "admin" } })
        : Response.json({ error: "Refused", ...refusal }, { status: 403 }),
    );
    const rendered = await request.run("session=oauth", () =>
      AdminRootLayout({ children: "child" }),
    );
    expect(rendered.props.children.type).toBe(
      "code" in refusal ? AdminSignInRequired : AdminLayout,
    );
  });
  it.each(["user", "anonymous"])("retains redirect for %s before deployment", async (role) => {
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      paths.push(new URL(url).pathname);
      return role === "user"
        ? Response.json({ user: { role } })
        : Response.json({ error: "denied" }, { status: 401 });
    });
    await expect(
      request.run("session=other", () => AdminRootLayout({ children: "child" })),
    ).rejects.toThrow("redirect:/");
    expect(paths).toEqual(["/api/me"]);
  });
});
