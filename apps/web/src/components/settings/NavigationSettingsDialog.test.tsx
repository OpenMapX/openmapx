import { useNavigationStore } from "@openmapx/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileRuntimeProvider } from "@/lib/mobile/MobileRuntimeProvider";
import { render, screen } from "@/test";
import { createNativeShellScope } from "@/test/nativeShell";
import { NavigationSettingsDialog } from "./NavigationSettingsDialog";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const show = (scope: unknown) =>
  render(
    <MobileRuntimeProvider webBuildId="web-build-1" scope={scope}>
      <NavigationSettingsDialog open onClose={() => {}} />
    </MobileRuntimeProvider>,
  );

describe("NavigationSettingsDialog", () => {
  afterEach(() => useNavigationStore.setState({ navigationAuthority: "browser" }));

  it("offers the browser's voices and a test in a browser", () => {
    show({});
    expect(screen.getByText("navigationSettings.voice")).toBeInTheDocument();
    expect(screen.getByText("navigationSettings.voiceTest")).toBeInTheDocument();
  });

  it("leaves them out in the installed app, which speaks with the phone's voice", () => {
    show(createNativeShellScope(() => undefined).scope);
    expect(screen.getByText("navigationSettings.voiceGuidance")).toBeInTheDocument();
    expect(screen.queryByText("navigationSettings.voice")).toBeNull();
    expect(screen.queryByText("navigationSettings.voiceTest")).toBeNull();
  });
});
