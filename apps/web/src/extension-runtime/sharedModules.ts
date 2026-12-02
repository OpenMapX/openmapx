"use client";

import * as emotionReact from "@emotion/react";
import * as emotionStyled from "@emotion/styled";
import * as barrel from "@mui/material";
import * as muiColors from "@mui/material/colors";
import * as muiStyles from "@mui/material/styles";
import * as muiUtils from "@mui/material/utils";
import { SHARED_MUI_SUBPATHS } from "@openmapx/web-sdk/shared";
import * as reactQuery from "@tanstack/react-query";
import * as maplibre from "maplibre-gl";
import * as react from "react";
import * as jsxRuntime from "react/jsx-runtime";
import * as reactDom from "react-dom";
import { configureMapLibreRuntime } from "@/lib/maplibreRuntime";
import { webSdkHost } from "./webSdkHost";

declare global {
  var __openmapxShared: Readonly<Record<string, unknown>> | undefined;
}

// Installed bundles are built with the host's packages left external and read
// them from this registry, so they share one React, one MUI theme, one query
// client and one MapLibre with the page.
const muiNames = Object.freeze({ __esModule: true, ...barrel });

const registry: Record<string, unknown> = Object.create(null);
registry.react = react;
registry["react/jsx-runtime"] = jsxRuntime;
registry["react-dom"] = reactDom;
registry["maplibre-gl"] = configureMapLibreRuntime(maplibre);
registry["@mui/material"] = muiNames;
registry["@mui/material/styles"] = muiStyles;
registry["@mui/material/utils"] = muiUtils;
registry["@mui/material/colors"] = muiColors;
registry["@emotion/react"] = emotionReact;
registry["@emotion/styled"] = emotionStyled;
registry["@tanstack/react-query"] = reactQuery;
registry["@openmapx/web-sdk"] = webSdkHost;
for (const name of SHARED_MUI_SUBPATHS) {
  // A subpath's default is the component; its named members (svgIconClasses,
  // createSvgIcon from the icon packages, …) all live in the barrel too.
  registry[`@mui/material/${name}`] = Object.freeze(
    Object.create(muiNames, {
      default: { value: muiNames[name as keyof typeof muiNames], enumerable: true },
    }),
  );
}

globalThis.__openmapxShared = Object.freeze(registry);
