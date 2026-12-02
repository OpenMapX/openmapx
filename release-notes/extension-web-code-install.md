---
impacts: [breaking, security]
---

## What changes

Installed extensions can now add UI to the web app and to the mobile app's web
view. An integration artifact may carry a prebuilt browser bundle,
`dist/web/index.mjs` (at most 16 MiB), declared in its manifest as
`frontend.entry` together with a `webPlatform`, and up to 100 message files
`messages/<locale>.json` of at most 256 KiB each. The bundle can add a map
layer, a legend, a panel and a map control where its manifest declares them.

This code runs in the browser of every visitor of the instance, signed in or
not, and in the mobile app's web view, with the page's full access: to the
visitor's session, account and data on this instance. Nothing sandboxes it, and
the content security policy does not narrow it, because the page loads it on
purpose. In the mobile app it can use the app's bridge like any page code, for
example to take a one-shot location fix, and on iOS it can ask for the device
location through the system prompt. Install only extensions you trust; a
verified catalog entry means a maintainer reviewed that version and the host
checks its pinned bytes, not that the code was audited.

An extension ships browser code when its `manifest.json` declares
`frontend.entry` and its archive holds `dist/web/index.mjs`. Once it is
installed and enabled, the public integration list (`GET /api/integrations`)
names that file as its `files.webEntry`. The standalone install dialog in
**Admin → Extensions** now warns about browser code beside the warning about
backend code.

Every install path (the admin install, the extension store, the
`openmapx integrations install` command) and packaging with
`openmapx-ext package` now check the browser files the same way. They refuse a
bundle the manifest does not declare, a declared bundle that is missing or is
not a regular file, a manifest declaring a map layer, legend, panel or map
control without `frontend.entry`, any other file or directory below `dist/web/`
(a code chunk, a source map or a second entry: the browser code must be one
bundled file), the retired `dist/frontend/index.js`, a file below `messages/`
that is not named `<locale>.json` in lower case (hidden files such as
`.DS_Store` are ignored), more message
files or larger ones than the limits allow, and a message file the web app
could not read (not UTF-8, not JSON, not an object of strings, nested too deep,
or with a dotted or reserved key). They also refuse a data source whose
`logoAsset` names a file the archive does not ship or a hard-linked file, and a
file below `assets/` whose path is longer than 512 characters, which the web
app would never serve. Unbundled `map-layer.tsx`,
`legend.tsx` and `panel.tsx` source next to the bundle is neither refused nor
packaged.

**On visitors' devices.** The service worker keeps an installed integration's
bundle, assets and message files in the Cache Storage cache
`openmapx:integration-files` (at most 512 files; a file unused for 30 days
expires). An integration's browser code can keep small values in this
browser's local storage under `openmapx:ext:<id>:<name>` and one IndexedDB
database `openmapx:ext:<id>`. This storage belongs to the browser, not to an
account: every account signed in there shares it, and signing out keeps it.
Deleting an account in a browser deletes every integration's storage there,
including that of integrations no longer enabled, which the web app finds
through the list of integrations that used storage on the device
(`openmapx:extensions:storage-owners`).

**Built-in integrations and the map.** The overlay ids, the layer selector's
sections and the toolbar legends now come from each integration's manifest
(`frontend.overlay.id`, `frontend.layerSelector.section`,
`frontend.legendKind`); the built-in manifests declare them with the values
that were fixed in the web app before, so shared map links and saved layer
choices keep working. When two enabled integrations claim the same overlay id
(without sharing one map layer), a built-in keeps it over an installed one,
otherwise the first one listed does; the other's map layer, legend and panel
are not shown and the browser console names it. Before, setting up the
overlays failed with an error in that case. The logo an installed integration
declares for a data source (`logoAsset`) now appears in the credits. An
installed integration's browser code can also add a button to the map controls
and a map click mode; its map sources, layers, images and click modes use ids
beginning with `ext:<id>:`.

## Who is affected

Operators deciding which community extensions to install, and every visitor
and mobile app user of an instance with such an extension installed and
enabled. Authors of integration artifacts: an archive with a message file the
web app could not read, a `logoAsset` naming a missing or hard-linked file, or
a file below `assets/` whose path is longer than 512 characters installed or
packaged before and is refused now. Operators of an instance with such an
extension installed: it keeps running, but is refused when it is updated or
restored from a backup. Authors of scripts that match the
installer's old refusal "Executable community integration code cannot be
installed without an isolation boundary", which no longer exists.

## Required action

None to update. Before installing or updating a community extension, check
whether its manifest declares `frontend.entry` and review its browser code as
you would its backend code. Extensions installed before this release keep
running: an artifact with browser code could not be installed until now. One
whose message files, source logos (missing or hard-linked) or asset paths
longer than 512 characters break the rules above is refused at its next
install or update until its author fixes them; a backup restore of such an
extension is refused too. Ask its author for a fixed version before you update
it or restore a backup that contains it.
