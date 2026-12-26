import { useNavigationStore, useSettingsStore } from "@openmapx/core";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NativeCommandError } from "../../mobile/bridgeClient";
import { TripCommands } from "./tripCommands";

const intl = vi.hoisted(() => ({ locale: "en" }));
vi.mock("next-intl", () => ({ useLocale: () => intl.locale }));
const request = vi.fn();
const runtime = {
  commands: new TripCommands({ request }, () => ({ sessionId: "trip-1", revision: 4 })),
};
vi.mock("../../mobile/MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => runtime }));

import { TripSettingsSync } from "./TripSettingsSync";

const sent = () => request.mock.calls.map(([type, payload]) => [type, payload]);
/** Changes something and lets the commands it causes go out. */
const change = (apply: () => void) => act(async () => apply());

describe("TripSettingsSync", () => {
  const settings = useSettingsStore.getState();
  const navigation = useNavigationStore.getState();
  beforeEach(() => {
    intl.locale = "en";
    request.mockReset().mockResolvedValue({ type: "snapshot.update", payload: {} });
  });
  afterEach(() => {
    useSettingsStore.setState(settings);
    useNavigationStore.setState(navigation);
  });

  it("tells the running trip about each setting that changes, and nothing else", async () => {
    const { rerender } = render(<TripSettingsSync />);
    await change(() => useSettingsStore.setState({ theme: "dark" } as never));
    expect(sent()).toEqual([]);

    await change(() => useSettingsStore.setState({ units: "imperial" }));
    await change(() => useSettingsStore.getState().setVoiceGuidanceTiming("early"));
    await change(() => useNavigationStore.getState().toggleVoice());
    intl.locale = "de";
    await change(() => rerender(<TripSettingsSync />));
    expect(sent()).toEqual([
      ["settings.update", { units: "imperial" }],
      ["settings.update", { voiceTiming: "early" }],
      ["settings.update", { voiceEnabled: !navigation.voiceEnabled }],
      ["settings.update", { locale: "de" }],
    ]);
    expect(request).toHaveBeenLastCalledWith("settings.update", expect.anything(), {
      sessionId: "trip-1",
      revision: 4,
    });
  });

  it("goes on after a change that no trip was there to take", async () => {
    request.mockRejectedValueOnce(new NativeCommandError("no-session"));
    render(<TripSettingsSync />);
    await change(() => useSettingsStore.setState({ units: "imperial" }));
    await change(() => useSettingsStore.setState({ units: "metric" }));
    expect(sent()).toEqual([
      ["settings.update", { units: "imperial" }],
      ["settings.update", { units: "metric" }],
    ]);
  });
});
