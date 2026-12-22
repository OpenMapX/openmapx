import { STORAGE_KEYS } from "@openmapx/core";
import type { AiSearchDisclosure } from "@openmapx/core/api-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IntegrationDisclosuresProvider } from "@/lib/integrationDisclosuresContext";
import { act, fireEvent, render, screen } from "@/test";
import { useNlpCloudConsent } from "../search/useNlpCloudConsent";
import { NlpCloudPreference } from "./NlpCloudPreference";

const { session, parse } = vi.hoisted(() => ({ session: vi.fn(), parse: vi.fn() }));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useSession: session,
  useNlpSearch: parse,
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const processor = {
  id: "provider",
  name: "Example Provider",
  countryCode: "DE",
  privacyUrl: "https://example.test/privacy",
};

const disclosure: AiSearchDisclosure = {
  type: "ai-search",
  integrationId: "search-nlp",
  aiActive: true,
  localActive: true,
  cloudActive: true,
  cloudAvailable: true,
  cloudConsentRequired: true,
  cloudRequiresSignIn: true,
  cloudProviderLabels: ["Model"],
  cloudProcessors: [processor],
};
const submission = {
  query: "coffee shops",
  aiSearchEnabled: true,
  selectionRevision: 0,
  mapCenter: [1, 1] as [number, number],
  mapBbox: { west: 0, south: 0, east: 2, north: 2 },
};

function ActiveSearch() {
  const { showConsent } = useNlpCloudConsent({
    submission,
    owned: true,
    ownsSubmission: () => true,
    locale: "en",
  });
  return showConsent ? <span>waiting for consent</span> : null;
}

function view(current = disclosure) {
  return (
    <IntegrationDisclosuresProvider value={[current]}>
      <NlpCloudPreference />
      <ActiveSearch />
    </IntegrationDisclosuresProvider>
  );
}

function enable() {
  fireEvent.click(screen.getByRole("switch"));
  expect(screen.getByRole("dialog").textContent).toContain(processor.name);
  fireEvent.click(screen.getByRole("button", { name: "Enable" }));
}

describe("Cloud AI search preference", () => {
  beforeEach(() => {
    localStorage.clear();
    session.mockReturnValue({ data: { user: { id: "alice" } } });
    parse.mockReset().mockReturnValue({ data: undefined, isFetching: false });
  });

  it("discloses recipients before enabling and withdraws immediately in mounted searches", () => {
    const first = render(view());
    expect(screen.getByText("waiting for consent")).toBeTruthy();
    enable();
    expect(localStorage.getItem(STORAGE_KEYS.nlpCloudConsent.key)).not.toContain("alice");
    first.unmount();
    render(view());
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    expect(parse.mock.calls.at(-1)?.[5]).toBe("consented");
    fireEvent.click(screen.getByRole("switch"));
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
    expect(parse.mock.calls.at(-1)?.[5]).toBe("deny");
    expect(screen.queryByText("waiting for consent")).toBeNull();
  });

  it("does not resend an already submitted query when cloud processing is enabled in settings", () => {
    const current = render(view());
    enable();
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    expect(parse.mock.calls.at(-1)?.[5]).toBe("deny");
    current.unmount();
    render(view());
    expect(parse.mock.calls.at(-1)?.[5]).toBe("consented");
    fireEvent.click(screen.getByRole("switch"));
    enable();
    expect(parse.mock.calls.at(-1)?.[5]).toBe("deny");
  });

  it.each(["account", "provider", "processor", "policy"])(
    "asks again after the %s changes without waiting for a remount",
    (change) => {
      const current = render(view());
      enable();
      if (change === "account") session.mockReturnValue({ data: { user: { id: "bob" } } });
      current.rerender(
        view({
          ...disclosure,
          ...(change === "processor" && {
            cloudProcessors: [{ ...processor, privacyUrl: "https://elsewhere.test/" }],
          }),
          ...(change === "provider" && { cloudProviderLabels: ["New model"] }),
          ...(change === "policy" && { cloudConsentRequired: false, cloudRequiresSignIn: false }),
        }),
      );
      expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
      expect(screen.getByText("waiting for consent")).toBeTruthy();
      expect(parse.mock.calls.at(-1)?.[5]).toBe("deny");
    },
  );

  it("honors cross-tab withdrawal and cleared storage", () => {
    const first = render(view());
    enable();
    const accepted = localStorage.getItem(STORAGE_KEYS.nlpCloudConsent.key);
    first.unmount();
    const second = render(view());
    fireEvent.click(screen.getByRole("switch"));
    const rejected = localStorage.getItem(STORAGE_KEYS.nlpCloudConsent.key);
    second.unmount();
    localStorage.setItem(STORAGE_KEYS.nlpCloudConsent.key, String(accepted));
    render(view());
    expect(parse.mock.calls.at(-1)?.[5]).toBe("consented");
    act(() => {
      localStorage.setItem(STORAGE_KEYS.nlpCloudConsent.key, String(rejected));
      window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEYS.nlpCloudConsent.key }));
    });
    expect(parse.mock.calls.at(-1)?.[5]).toBe("deny");
    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(screen.getByText("waiting for consent")).toBeTruthy();
  });

  it.each([{ cloudAvailable: false }, { cloudProcessors: [] }])(
    "keeps cloud off when unavailable or undisclosed (%j)",
    (overrides) => {
      render(view({ ...disclosure, ...overrides }));
      expect(screen.queryByRole("switch")).toBeNull();
      expect(screen.queryByText("waiting for consent")).toBeNull();
      expect(parse.mock.calls.at(-1)?.[5]).toBe("deny");
    },
  );
});
