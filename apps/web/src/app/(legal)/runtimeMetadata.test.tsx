import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const metadata = vi.hoisted(() => vi.fn());
const legal = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core/server-api", () => ({
  fetchIntegrationMetadata: metadata,
  fetchLegalConfig: legal,
}));
vi.mock("next-intl/server", () => ({ getLocale: async () => "en" }));
vi.mock("./privacy/content.en", () => ({ default: () => null }));
vi.mock("./terms/content.en", () => ({ default: () => null }));

beforeEach(() => {
  metadata.mockReset();
  legal.mockReset().mockResolvedValue({ name: "Example Maps GmbH" });
});

describe.each(["privacy", "terms"])("%s runtime metadata", (page) => {
  it("passes integration and disclosure projections from exactly one acquisition", async () => {
    const snapshot = {
      revision: "a".repeat(64),
      integrations: [
        {
          id: "runtime-source",
          name: "Runtime source",
          enabled: true,
          isBuiltIn: true,
          domains: ["weather"],
        },
      ],
      frameworkStrings: {},
      disclosures: [
        { type: "email", provider: "smtp", vendorName: "", countryCode: "", transfer: "none" },
      ],
      safeMode: false,
    };
    metadata.mockResolvedValue(snapshot);
    const Page =
      page === "privacy"
        ? (await import("./privacy/page")).default
        : (await import("./terms/page")).default;
    const result = (await Page()) as ReactElement<{
      children: ReactElement<Record<string, unknown>>;
    }>;
    expect(metadata).toHaveBeenCalledTimes(1);
    expect(result.props.children.props).toMatchObject({
      integrations: snapshot.integrations,
      disclosures: snapshot.disclosures,
    });
    expect(result.props.children.props).not.toHaveProperty("capabilities");
  });

  it("preserves empty legal tables when metadata cannot be acquired", async () => {
    metadata.mockResolvedValue(null);
    const Page =
      page === "privacy"
        ? (await import("./privacy/page")).default
        : (await import("./terms/page")).default;
    const result = (await Page()) as ReactElement<{
      children: ReactElement<Record<string, unknown>>;
    }>;
    // The privacy page keeps the failure visible, so it can say the extensions could not be listed.
    expect(result.props.children.props).toMatchObject({
      integrations: page === "privacy" ? null : [],
      disclosures: [],
    });
    expect(metadata).toHaveBeenCalledTimes(1);
  });

  it("shows an error state instead of the content when the legal facts cannot be loaded", async () => {
    metadata.mockResolvedValue(null);
    legal.mockResolvedValue(null);
    const { LegalConfigUnavailable } = await import("@/components/legal/LegalConfigUnavailable");
    const Page =
      page === "privacy"
        ? (await import("./privacy/page")).default
        : (await import("./terms/page")).default;
    const result = (await Page()) as ReactElement<{
      sections: unknown[];
      children: ReactElement<Record<string, unknown>>;
    }>;
    expect(result.props.children.type).toBe(LegalConfigUnavailable);
    expect(result.props.sections).toEqual([]);
  });
});
