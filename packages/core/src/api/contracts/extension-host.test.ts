import { describe, expect, it, vi } from "vitest";
import { hostExtensionRequestSchema, hostExtensionResponseSchema } from "./extension-host";

const id = "region-tools";
const confirmation = "e".repeat(64);
const manifestUrl = "https://example.org/extension.json";

describe("the host's extension commands", () => {
  it.each([
    { action: "enable", target: { id } },
    { action: "disable", target: { id } },
    { action: "remove", target: { id, data: "keep" } },
    { action: "remove", target: { id, data: "remove" } },
    { action: "purge", target: { id } },
    { action: "resolve", target: { id } },
    {
      action: "preview",
      target: { id },
      inspections: { identity: confirmation, repositories: [], integrations: [] },
    },
    { action: "resolve", target: { manifestUrl } },
    { action: "install", target: { manifestUrl, confirmation, settings: { limit: "4" } } },
    { action: "install", target: { id, confirmation } },
    { action: "update", target: { id, confirmation, settings: { limit: "4" } } },
  ])("accepts a complete $action command", (request) => {
    expect(hostExtensionRequestSchema.parse(request)).toEqual(request);
  });

  it.each([
    { action: "enable", target: { id, acknowledgeAdvisory: confirmation } },
    { action: "enable", target: { id, actorId: "admin" } },
    { action: "disable", target: { id, reason: "advisory" } },
    { action: "remove", target: { id } },
    { action: "remove", target: { id, data: "purge" } },
    { action: "purge", target: { id: "../etc" } },
    { action: "purge", target: { id, services: ["other"] } },
    { action: "shell", target: { id } },
    { action: "preview", target: { manifestUrl, id } },
    { action: "preview", target: { id: "" } },
    { action: "preview", target: { id }, actorId: "admin" },
    { action: "install", target: { id, confirmation, sourceTrust: "verified" } },
    { action: "install", target: { id, confirmation, manifest: {} } },
    { action: "install", target: { id, confirmation, manifestUrl } },
    { action: "install", target: { manifestUrl } },
    { action: "update", target: { id } },
    { action: "update", target: { id, confirmation: "pending" } },
    { action: "update", target: { id, confirmation, manifestUrl } },
    // The host CLI backs up before it asks; the update takes no backup choice.
    { action: "update", target: { id, confirmation, backup: false } },
    { action: "update", target: { id, confirmation, settings: { key: "x".repeat(16_385) } } },
  ])("refuses an ambiguous or unauthorized $action command", (request) => {
    expect(hostExtensionRequestSchema.safeParse(request).success).toBe(false);
  });

  it("rejects oversized inspection arrays before validating their members", () => {
    const read = vi.fn();
    const oversized = (length: number) => Object.defineProperty(Array(length), 0, { get: read });
    const result = hostExtensionRequestSchema.safeParse({
      action: "preview",
      target: { id },
      inspections: {
        identity: confirmation,
        repositories: [
          {
            url: manifestUrl,
            commit: "a".repeat(40),
            missingHostPaths: oversized(65),
            services: oversized(65),
          },
        ],
        integrations: oversized(257),
      },
    });
    expect(result.error?.issues.map((issue) => issue.code)).toEqual([
      "too_big",
      "too_big",
      "too_big",
    ]);
    expect(read).not.toHaveBeenCalled();
  });

  it("only carries typed results, with no free text for a refusal", () => {
    const jobId = "9caf5a88-c1ed-4db4-b976-6aaadb6fa9b2";
    expect(hostExtensionResponseSchema.parse({ outcome: "queued", jobId })).toEqual({
      outcome: "queued",
      jobId,
    });
    expect(
      hostExtensionResponseSchema.safeParse({ outcome: "queued", jobId: "some terminal text" })
        .success,
    ).toBe(false);
    expect(
      hostExtensionResponseSchema.safeParse({
        outcome: "refused",
        reason: "settings",
        message: "private",
      }).success,
    ).toBe(false);
    expect(
      hostExtensionResponseSchema.safeParse({ outcome: "refused", reason: "unknown code" }).success,
    ).toBe(false);
  });
});
