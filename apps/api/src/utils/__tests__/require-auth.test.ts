import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { getUserId, requireAuthHook } from "../require-auth";

vi.mock("../../auth", () => ({
  auth: { api: { getSession: async () => ({ user: { id: "b" } }) } },
}));

it("admits absent or matching expected users and refuses a changed session", async () => {
  const app = Fastify();
  app.addHook("onRequest", requireAuthHook);
  app.get("/", async (request) => getUserId(request));
  try {
    expect((await app.inject("/")).body).toBe("b");
    const request = (owner: string) =>
      app.inject({ url: "/", headers: { "x-openmapx-expected-user": owner } });
    expect((await request("b")).body).toBe("b");
    for (const owner of ["a", ""]) {
      const response = await request(owner);
      expect(response.statusCode).toBe(401);
      expect(response.json().message).toBe("Session changed");
    }
  } finally {
    await app.close();
  }
});
