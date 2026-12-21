import type { Attribution } from "@openmapx/mobility-core/attribution";

/**
 * Credits for the globe's bundled textures; see `apps/web/public/globe/README.md`.
 * Publisher names are proper nouns and are not translated.
 */

export const MILKY_WAY_ATTRIBUTION: Attribution = {
  sourceId: "eso-milky-way",
  name: "ESO/S. Brunier",
  modified: true,
  notes:
    "The panorama was resized and recompressed. Faint point stars were removed and the sky is dimmed when drawn.",
  url: "https://www.eso.org/public/images/eso0932a/",
  licensing: {
    version: 1,
    bindings: [
      {
        scope: "data",
        subject: "ESO all-sky Milky Way panorama (eso0932a), resized, faint stars removed, dimmed",
        license: {
          kind: "spdx",
          expression: "CC-BY-4.0",
          url: "https://creativecommons.org/licenses/by/4.0/",
        },
        attribution: {
          placement: "visible",
          surfaces: ["map"],
          basis: "provider-terms",
          reviewedAt: "2026-12-21",
          evidenceUrls: [
            "https://www.eso.org/public/copyright/",
            "https://www.eso.org/public/images/eso0932a/",
          ],
          reason: "Keep the exact ESO image credit readable beside the modified panorama.",
          compactText: '<a href="https://www.eso.org/public/images/eso0932a/">ESO/S. Brunier</a>',
        },
      },
    ],
  },
};

export const NIGHT_LIGHTS_ATTRIBUTION: Attribution = {
  sourceId: "nasa-black-marble",
  name: "NASA Earth Observatory",
  notes:
    "NASA Earth Observatory, using Suomi NPP VIIRS data processed at NASA’s Goddard Space Flight Center. Resized and recompressed in grayscale.",
  url: "https://science.nasa.gov/earth/earth-observatory/earth-at-night/maps/",
  licensing: {
    version: 1,
    bindings: [
      {
        scope: "data",
        subject: "NASA Black Marble 2016 night lights, resized",
        license: {
          kind: "public-domain",
          name: "U.S. Public Domain",
          url: "https://www.earthdata.nasa.gov/engage/open-data-services-software-policies/data-use-guidance",
        },
      },
    ],
  },
};
