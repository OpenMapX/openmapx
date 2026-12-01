import { describe, expect, it } from "vitest";
import * as sdk from "../index";
import { isSharedSpecifier, WEB_SDK_EXPORTS } from "../shared";
import { provideWebSdkHost } from "../testing";

describe("@openmapx/web-sdk surface", () => {
  it("lists every contract member exactly once", () => {
    expect(new Set(WEB_SDK_EXPORTS).size).toBe(WEB_SDK_EXPORTS.length);
    expect(Object.keys(sdk).sort()).toEqual([...WEB_SDK_EXPORTS].sort());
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

  it("rebinds every importer when a test provides a host", () => {
    provideWebSdkHost({ useLocale: () => "de" });
    expect(sdk.useLocale()).toBe("de");
    provideWebSdkHost({});
    expect(() => sdk.useLocale()).toThrow(/provided by the OpenMapX web app/);
  });
});
