import { en } from "@openmapx/i18n";
import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import { OfflineNavigationBanner } from "./OfflineNavigationBanner";

function renderBanner(props: Partial<React.ComponentProps<typeof OfflineNavigationBanner>> = {}) {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <OfflineNavigationBanner
        connectivity="offline"
        rerouteUnavailable
        liveDataUnavailable
        coverage={{ kind: "not-downloaded", packageIds: [] }}
        {...props}
      />
    </NextIntlClientProvider>,
  );
}

describe("OfflineNavigationBanner", () => {
  it("explains route continuation, unavailable rerouting, live data, and missing map", () => {
    renderBanner();
    const banner = screen.getByTestId("offline-navigation-banner");
    expect(banner.textContent).toContain("Route continuation is available offline.");
    expect(banner.textContent).toContain("Rerouting is unavailable offline.");
    expect(banner.textContent).toContain("Live traffic");
    expect(banner.textContent).toContain("map for this location is not downloaded");
  });

  it("speaks only of missing live data while online", () => {
    renderBanner({ connectivity: "online", rerouteUnavailable: false });
    const banner = screen.getByTestId("offline-navigation-banner");
    expect(banner.textContent).toContain("Live traffic");
    expect(banner.textContent).not.toMatch(/offline|not downloaded/i);
  });

  it("is not there while nothing is missing", () => {
    renderBanner({ connectivity: "online", rerouteUnavailable: false, liveDataUnavailable: false });
    expect(screen.queryByTestId("offline-navigation-banner")).toBeNull();
  });
});
