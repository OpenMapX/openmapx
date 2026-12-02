---
impacts: [breaking]
---

## What changes

The API and the web app gain what installed extensions' browser code will need.
Extension UI cannot be installed yet: an install still refuses an artifact that
ships a browser bundle (`dist/web/index.mjs`) or declares a map layer, legend,
panel, map control or `frontend.entry`.

**A new public route.** `GET /api/integration-files/{id}/{digest}/{path}` serves
an enabled integration's files below `dist/web/`, `assets/` and `messages/`,
without signing in, because anonymous visitors load the same map. The digest
in the path is a SHA-256 over all of these files, recorded when the API loads
the integration. The route answers only a file that was recorded then, whose
bytes still match, and none reached through a symbolic link; every other
request, a disabled integration and an outdated digest included, gets the same
`404`. Answers are cached for a year as immutable, carry the file's SHA-256 as
`ETag`, `X-Content-Type-Options: nosniff` and
`Cross-Origin-Resource-Policy: cross-origin`; an SVG carries a policy that
runs nothing, and an unknown file type is sent as a download. JavaScript, CSS
and SVG answers are compressed. The route shares the tile requests' rate limit.
Installed extensions can already ship `assets/` and `messages/` files, so these
files of an installed, enabled extension become publicly readable with this
release. No built-in integration ships such files.

**The integrations response.** `GET /api/integrations` gains `safeMode`
(always present, `true` while the API runs in safe mode) and, for an
integration that ships files, `files` with the digest, the web entry when there
is one, and the locales of its message files. The web app reads them: it loads
an integration's message files, with English beneath the visitor's language so
a partly translated extension falls back per text, and resolves an
integration's label keys against them. An extension's browser bundle would
mount only into the places its manifest declares, behind an error boundary,
and an integration panel opens in the sidebar.

**The OpenAPI document.** The catch-all path parameter of
`/api/auth/{wildcard}`, `/api/maptiler/{wildcard}` and
`/api/integrations/data-source/{id}/detail/{wildcard}` is now named `wildcard`
instead of `*`, and described as matching the rest of the path, slashes
included. The URLs the API answers are unchanged. The generated
runtime-metadata SDK leaves the new file route out, because browsers load those
files directly.

**For extension authors.** The private package `@openmapx/web-sdk` (Apache-2.0)
describes what an extension's browser bundle compiles against: the `WebSdk`
contract, the list of modules the web app shares with it, and a test host. It
is not published yet. `@openmapx/extension-contracts` gains
`checkIntegrationMessages`, the check the web app applies to a message file.

## Who is affected

Operators of installations with installed extensions that ship `assets/` or
`messages/` files: those files are now readable by anyone who can reach the
API. Maintainers of API clients generated from the OpenAPI document: the three
routes above have a renamed path parameter, and the integrations response
has a new required field. Visitors and administrators see no change until
extensions with browser code can be installed.

## Required action

None for operators: the change applies with the update and needs no
configuration. Before updating, check that no installed extension keeps
anything in `assets/` or `messages/` that should not be public; such a file
stops being served when the extension is disabled or removed. Regenerate API
clients built from the OpenAPI document and use the parameter name `wildcard`;
requests themselves do not change.
