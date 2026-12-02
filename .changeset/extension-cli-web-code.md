---
"@openmapx/extension-cli": minor
"@openmapx/extension-contracts": patch
---

Package and validate integrations that ship browser code. A manifest declaring
`frontend.entry: "dist/web/index.mjs"` gets its prebuilt bundle (at most 16 MiB)
packaged, and every `messages/<locale>.json` is packaged (at most 100 files of
256 KiB each). Unbundled `map-layer.tsx`, `legend.tsx` and `panel.tsx` source is
left behind instead of refusing the package.

`openmapx-ext package` and `validate` now refuse: a declared `frontend.entry`
whose bundle was not built ("Manifest declares frontend.entry but
dist/web/index.mjs is missing") or is a symbolic link, a bundle the manifest
does not declare, a map layer, legend, panel or map control declared without
`frontend.entry` ("manifest.frontend.entry: required when the manifest declares
mapLayer, legend, panel or mapControl"), any other file below `dist/web/` such
as a code chunk or a source map (the browser code must be one bundled file),
the retired `dist/frontend/index.js`, a file below `messages/` not named
`<locale>.json` in lower case (hidden files are left out), and a message
file that is not UTF-8, not JSON or not accepted by `checkIntegrationMessages`,
naming the file and the reason. They also refuse a data source whose
`logoAsset` names a file the package does not ship or that is not a regular
file ("Data source <id> declares logoAsset <path> but the file is missing"),
or a hard-linked one, which packaging used to leave out silently, and a file
below `assets/` whose path is longer than 512 characters, which the web app
would never serve. A source tree that packaged before can therefore be refused
now, because of a message file (which packaging used to leave out), a missing
or hard-linked logo or an over-long asset path; fix the file or the manifest.
Instances apply the same checks when they install an artifact, so an extension
installed earlier with such a file is refused when it is updated or restored
from a backup until a fixed version is published.
`INTEGRATION_ARCHIVE_LIMITS.pathLength` in `@openmapx/extension-contracts`
holds the 512-character limit, and `integrationArchiveEntryKind` classifies no
longer path. The message "Executable community integration
code cannot be installed without an isolation boundary" is gone; update scripts
that match it.

The `@openmapx/extension-contracts` README no longer says that integration
artifacts are declarative only.
