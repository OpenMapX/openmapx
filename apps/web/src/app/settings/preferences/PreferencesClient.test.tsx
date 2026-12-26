import { STORAGE_KEYS, useNavigationStore } from "@openmapx/core";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSession: () => ({ data: null, isPending: false }),
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const request = vi.fn(async () => ({ type: "snapshot.update" as const, payload: {} }));
const runtime = {
  commands: new TripCommands({ request }, () => ({ sessionId: null, revision: null })),
};

vi.mock("@/lib/mobile/MobileRuntimeProvider", () => ({
  useMobileRuntimeContext: () => runtime,
}));

import { TripSettingsSync } from "@/lib/navigation/trip/TripSettingsSync";
import { TripCommands } from "@/lib/navigation/trip/tripCommands";
import { PreferencesClient } from "./PreferencesClient";

const voiceSwitch = () => screen.getByRole("switch", { name: "settings.voiceGuidance" });
const screenSwitch = () => screen.getByRole("switch", { name: "settings.keepScreenOn" });

describe("PreferencesClient", () => {
  const { voiceEnabled, keepScreenOn } = useNavigationStore.getState();
  beforeEach(() => {
    request.mockClear();
    useNavigationStore.setState({ voiceEnabled: true, keepScreenOn: true });
  });
  afterEach(() => useNavigationStore.setState({ voiceEnabled, keepScreenOn }));

  it("describes why haptics are disabled on unsupported devices", () => {
    render(<PreferencesClient />);
    const toggle = screen.getByRole("switch", { name: "settings.haptics" });
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    expect(toggle).toHaveAccessibleDescription("settings.hapticsUnsupported");
  });
  it("only keeps an offline copy of saved places after choosing it", () => {
    render(<PreferencesClient />);
    const toggle = screen.getByRole("switch", { name: /settings\.offlineSavedPlaces/ });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(localStorage.getItem(STORAGE_KEYS.offlineSavedPlaces.key)).toBe("true");
    fireEvent.click(toggle);
    expect(localStorage.getItem(STORAGE_KEYS.offlineSavedPlaces.key)).toBeNull();
  });

  it("stores voice and keep-screen-on changes and tells the trip about them", async () => {
    render(
      <>
        <TripSettingsSync />
        <PreferencesClient />
      </>,
    );

    fireEvent.click(voiceSwitch());
    fireEvent.click(screenSwitch());

    expect(useNavigationStore.getState()).toMatchObject({
      voiceEnabled: false,
      keepScreenOn: false,
    });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request).toHaveBeenCalledWith("settings.update", { voiceEnabled: false }, {});
    expect(request).toHaveBeenCalledWith("settings.update", { keepScreenOn: false }, {});
  });
});
