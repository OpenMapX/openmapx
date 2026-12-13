import { integrationAdminOperations } from "@openmapx/core/api-contracts";
import { expect, it, vi } from "vitest";
import { generateDocument } from "../document";

it("documents the integration admin operations with their statuses, headers and auth", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    throw Error("Network denied");
  });
  try {
    const document = JSON.parse(await generateDocument());
    const tagged = Object.values(document.paths)
      .flatMap((item) =>
        Object.values(item as Record<string, { tags?: string[]; operationId: string }>),
      )
      .filter((operation) => operation.tags?.includes("integration-admin"))
      .map((operation) => operation.operationId);
    expect(tagged.sort()).toEqual(Object.keys(integrationAdminOperations).sort());
    const standalone = "/api/admin/standalone-integrations";
    expect(Object.keys(document.paths).filter((path) => path.startsWith(standalone))).toEqual([
      standalone,
    ]);
    expect(Object.keys(document.paths[standalone])).toEqual(["get"]);
    for (const [id, contract] of Object.entries(integrationAdminOperations)) {
      const actual =
        document.paths[contract.path.replace(/:([^/]+)/g, "{$1}")][contract.method.toLowerCase()];
      expect(actual.operationId).toBe(id);
      expect(actual["x-openmapx-auth"]).toBe("admin");
      expect(Object.keys(actual.responses).sort()).toEqual(Object.keys(contract.responses).sort());
      for (const [status, response] of Object.entries(contract.responses))
        if (response.kind === "empty")
          expect(actual.responses[status]).not.toHaveProperty("content");
        else expect(Object.keys(actual.responses[status].content)).toEqual(["application/json"]);
      expect(actual.responses["429"].headers).toHaveProperty("retry-after");
    }
    const hours = document.paths["/api/admin/integrations/{id}/health/history"].get.parameters.find(
      (p: { name: string }) => p.name === "hours",
    );
    expect(hours).toMatchObject({
      required: false,
      schema: { type: "integer", minimum: 1, maximum: 168, default: 24 },
    });
    expect(document.paths["/api/admin/integrations/reload"].post.requestBody.required).toBe(false);
    expect(document.paths["/api/admin/integrations/{id}/config"].patch.requestBody.required).toBe(
      true,
    );
  } finally {
    network.mockRestore();
  }
}, 30000);
