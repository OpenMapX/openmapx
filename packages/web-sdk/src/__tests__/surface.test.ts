import type { SxProps, Theme } from "@mui/material/styles";
import { describe, expect, it } from "vitest";
import type { WebSdk } from "../contract";
import * as sdk from "../index";
import { isSharedSpecifier, WEB_SDK_EXPORTS } from "../shared";
import { provideWebSdkHost } from "../testing";

describe("@openmapx/web-sdk surface", () => {
  it("lists every contract member exactly once", () => {
    expect(new Set(WEB_SDK_EXPORTS).size).toBe(WEB_SDK_EXPORTS.length);
    expect(Object.keys(sdk).sort()).toEqual([...WEB_SDK_EXPORTS].sort());
  });

  it("leaves the app's mutation error ownership out", () => {
    for (const name of ["CALLER_SHOWS_ERRORS", "isErrorShownByCaller"]) {
      expect(name in sdk, name).toBe(false);
      expect((WEB_SDK_EXPORTS as readonly string[]).includes(name), name).toBe(false);
    }
  });

  it("recognises exactly the shared specifiers", () => {
    for (const s of [
      "react",
      "react/jsx-runtime",
      "@mui/material/Box",
      "@mui/material/SvgIcon",
      "@mui/material/useMediaQuery",
      "@mui/material/styles",
      "@openmapx/web-sdk",
    ])
      expect(isSharedSpecifier(s), s).toBe(true);
    for (const s of [
      "react/jsx-dev-runtime",
      "next-intl",
      "zustand",
      "@mui/icons-material/Close",
      "@mui/system",
      "@mui/material/Box/Box",
      "@mui/material/locale",
      "@mui/material/transitions",
      "@mui/material/PigmentGrid",
      "@openmapx/web-sdk/shared",
      "@openmapx/web-sdk/testing",
      "@openmapx/core",
    ])
      expect(isSharedSpecifier(s), s).toBe(false);
  });

  it("fails loudly outside the app", () => {
    expect(() => sdk.useMap()).toThrow(/provided by the OpenMapX web app/);
  });

  it("names the missing member, whatever kind of value it is", () => {
    expect(() => sdk.useMap()).toThrow(/provideWebSdkHost\(\) with useMap$/);
    expect(() => sdk.apiClient.get("/x")).toThrow(/provideWebSdkHost\(\) with apiClient$/);
    expect(() => `${sdk.BRAND}`).toThrow(/with BRAND$/);
    expect(() => [...sdk.MAP_LAYER_SLOTS]).toThrow(/with MAP_LAYER_SLOTS$/);
    expect(() => sdk.EMPTY_FEATURE_COLLECTION.features).toThrow(/with EMPTY_FEATURE_COLLECTION$/);
  });

  it("defines a bundle's slots without a host", () => {
    const module = { mapLayer: () => null };
    expect(sdk.defineWebIntegration(module)).toBe(module);
  });

  it("assigns every export from the host it binds", () => {
    const sentinels = Object.fromEntries(WEB_SDK_EXPORTS.map((name) => [name, Symbol(name)]));
    provideWebSdkHost(sentinels as unknown as Partial<WebSdk>);
    try {
      const exports = sdk as unknown as Record<string, unknown>;
      for (const name of WEB_SDK_EXPORTS) {
        if (name === "defineWebIntegration") continue;
        expect(exports[name], name).toBe(sentinels[name]);
      }
    } finally {
      provideWebSdkHost({});
    }
  });

  it("lets an author put the dialog paper style into an sx array", () => {
    // A parameter keeps the declared type; a local assignment would narrow it to the literal.
    // The return type is the assertion: an sx array element must be a single style object.
    const compose = (paper: WebSdk["mobileFullScreenDialogPaperSx"]): SxProps<Theme> => [
      paper,
      { p: 0 },
    ];
    expect(compose({ height: "100%" })).toHaveLength(2);
  });

  it("rebinds every importer when a test provides a host", () => {
    provideWebSdkHost({ useLocale: () => "de" });
    expect(sdk.useLocale()).toBe("de");
    provideWebSdkHost({});
    expect(() => sdk.useLocale()).toThrow(/provided by the OpenMapX web app/);
  });
});
