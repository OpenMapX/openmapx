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
not, with the page's full access: to the visitor's session, account and data on
this instance. Nothing sandboxes it, and the content security policy does not
narrow it, because the page loads it on purpose. Install only extensions you
trust; a verified catalog entry means a maintainer reviewed that version and
the host checks its pinned bytes, not that the code was audited.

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
or with a dotted or reserved key). Unbundled `map-layer.tsx`, `legend.tsx` and
`panel.tsx` source next to the bundle is neither refused nor packaged.

## Who is affected

Operators deciding which community extensions to install, and every visitor of
an instance with such an extension installed and enabled. Authors of
integration artifacts and of scripts that match the installer's old refusal
"Executable community integration code cannot be installed without an
isolation boundary", which no longer exists.

## Required action

None to update. Before installing or updating a community extension, check
whether its manifest declares `frontend.entry` and review its browser code as
you would its backend code. Extensions installed before this release do not
change: an artifact with browser code could not be installed until now.
