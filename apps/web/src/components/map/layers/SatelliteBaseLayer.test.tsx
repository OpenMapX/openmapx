import { useLayerStore } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientEnv } from "@/integration-api/runtime/env";
import { render, screen } from "@/test";
import { SatelliteBaseLayer } from "./SatelliteBaseLayer";

const state = vi.hoisted(() => ({
  basemapUnavailable: undefined as ClientEnv["basemapUnavailable"],
  online: true,
}));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "", basemapUnavailable: state.basemapUnavailable }),
}));
vi.mock("@/lib/useNetworkStatus", () => ({ useNetworkStatus: () => ({ online: state.online }) }));

const setup = en.layers.setupMap;
const unreachable = en.layers.serverUnreachable;

describe("the notice about a missing base map", () => {
  beforeEach(() => useLayerStore.getState().setActiveLayer("default"));

  it.each([
    { reason: undefined, online: true, notice: null },
    { reason: "unconfigured", online: true, notice: setup },
    { reason: "unconfirmed", online: true, notice: unreachable },
    // The notice about the device being offline is enough.
    { reason: "unconfirmed", online: false, notice: null },
  ] as const)("shows $notice when $reason and online is $online", ({ reason, online, notice }) => {
    state.basemapUnavailable = reason;
    state.online = online;
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <SatelliteBaseLayer />
      </NextIntlClientProvider>,
    );
    for (const text of [setup, unreachable]) {
      expect(Boolean(screen.queryByText(text))).toBe(text === notice);
    }
  });
});
