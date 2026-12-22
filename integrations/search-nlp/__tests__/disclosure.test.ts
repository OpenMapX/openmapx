import type { AiCloudProcessor, NlpProvider } from "@openmapx/integration-framework";
import { describe, expect, it, vi } from "vitest";
import { computeAiSearchDisclosure } from "../index";

function provider(options: {
  id: string;
  ai: boolean;
  cloud: boolean;
  processors?: AiCloudProcessor[];
}): NlpProvider {
  return {
    id: options.id,
    label: options.id,
    cacheKey: options.id,
    isAi: options.ai,
    requiresNetwork: options.cloud,
    cloudProcessors: options.processors ?? [],
    parseQuery: vi.fn(),
  };
}

const google: AiCloudProcessor = {
  id: "google",
  name: "Google (Gemini)",
  countryCode: "US",
  privacyUrl: "https://policies.google.com/privacy",
};

describe("computeAiSearchDisclosure", () => {
  it("does not present the deterministic keyword fallback as AI", () => {
    const disclosure = computeAiSearchDisclosure([
      provider({ id: "keyword", ai: false, cloud: false }),
    ]);
    expect(disclosure).toMatchObject({
      type: "ai-search",
      integrationId: "search-nlp",
      aiActive: false,
      localActive: false,
      cloudActive: false,
      cloudProcessors: [],
      cloudAvailable: false,
      cloudConsentRequired: false,
      cloudRequiresSignIn: false,
      cloudProviderLabels: [],
    });
  });

  it("reports local AI without a cloud processor", () => {
    const disclosure = computeAiSearchDisclosure([
      provider({ id: "local", ai: true, cloud: false }),
      provider({ id: "keyword", ai: false, cloud: false }),
    ]);
    expect(disclosure.aiActive).toBe(true);
    expect(disclosure.localActive).toBe(true);
    expect(disclosure.cloudActive).toBe(false);
  });

  it("publishes configured processor metadata and de-duplicates it", () => {
    const disclosure = computeAiSearchDisclosure([
      provider({ id: "gemini-fast", ai: true, cloud: true, processors: [google] }),
      provider({ id: "gemini-quality", ai: true, cloud: true, processors: [google] }),
    ]);
    expect(disclosure.cloudActive).toBe(true);
    expect(disclosure.cloudProcessors).toEqual([google]);
    expect(disclosure.cloudAvailable).toBe(true);
    expect(disclosure.cloudConsentRequired).toBe(true);
    expect(disclosure.cloudRequiresSignIn).toBe(true);
    expect(disclosure.cloudProviderLabels).toEqual(["gemini-fast", "gemini-quality"]);
  });

  it("does not hide one processor behind another using the same id", () => {
    const other = { ...google, name: "Other", privacyUrl: "https://other.example/privacy" };
    const disclosure = computeAiSearchDisclosure([
      provider({ id: "gemini", ai: true, cloud: true, processors: [google] }),
      provider({ id: "custom", ai: true, cloud: true, processors: [other] }),
    ]);
    expect(disclosure.cloudProcessors).toEqual([google, other]);
  });

  it("publishes the effective cloud privacy policy", () => {
    const providers = [provider({ id: "gemini", ai: true, cloud: true, processors: [google] })];

    expect(computeAiSearchDisclosure(providers, "strict")).toMatchObject({
      aiActive: false,
      cloudActive: false,
      cloudProcessors: [],
      cloudProviderLabels: [],
      cloudAvailable: false,
      cloudConsentRequired: false,
      cloudRequiresSignIn: false,
    });
    expect(computeAiSearchDisclosure(providers, "open")).toMatchObject({
      cloudActive: true,
      cloudAvailable: true,
      cloudConsentRequired: false,
      cloudRequiresSignIn: false,
    });
  });
});
