const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");

// Vendored map style. apps/web/public/styles/openmapx-{streets,dark}.json are a
// recolored derivative of OSM Bright (openmaptiles/osm-bright-gl-style). It is
// not an npm dependency, so scanLicenses doesn't see it — add its notice by
// hand. Dual-licensed BSD-3-Clause (style code) AND CC-BY-4.0 (visual design;
// the design license requires a visible "© OpenMapTiles" map credit, shown by
// the map's attribution control).
module.exports = [
  {
    name: "OSM Bright map style (openmaptiles/osm-bright-gl-style)",
    version: "vendored",
    license: "BSD-3-Clause AND CC-BY-4.0",
    projectUrl: "https://github.com/openmaptiles/osm-bright-gl-style",
    licenseText: `Copyright (c) 2024, MapTiler.com & OpenMapTiles contributors.
Copyright (c) 2014, Mapbox.
All rights reserved.

Derived from "Mapbox Open Styles" (https://github.com/mapbox/mapbox-gl-styles),
with modifications by MapTiler.com & OpenMapTiles contributors and a further
recolor by OpenMapX.

# Code license: BSD 3-Clause License

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimer.
* Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimer in the documentation
  and/or other materials provided with the distribution.
* Neither the name of the copyright holder nor the names of its contributors
  may be used to endorse or promote products derived from this software without
  specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR
ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

# Design license: CC-BY 4.0

The visual design features of the style are licensed under the Creative Commons
Attribution 4.0 license (https://creativecommons.org/licenses/by/4.0/). Products
or services using maps derived from the OpenMapTiles schema must visibly credit
"© OpenMapTiles" with a link to https://openmaptiles.org/, alongside
"© OpenStreetMap contributors". OpenMapX shows both in the map's attribution
control.`,
  },

  {
    name: "Material Icons",
    version: "vendored",
    license: "Apache-2.0",
    projectUrl: "https://github.com/google/material-design-icons",
    licenseUrl: "https://www.apache.org/licenses/LICENSE-2.0",
    licenseText: readFileSync(
      resolve(__dirname, "../public/fonts/MaterialIcons-LICENSE.txt"),
      "utf8",
    ),
  },
];
