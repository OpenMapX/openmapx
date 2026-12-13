---
impacts: [breaking, security, operator-action]
---

## What changes

The API no longer has a local administrator shortcut. A request from the API's
loopback address with the `X-OpenMapX-Local-Admin` header used to count as an
administrator without a session. Every admin request now needs a signed-in
administrator's session. Audit entries for Admin requests name that administrator. The host records extension changes separately without a browser session.
`OPENMAPX_LOCAL_ADMIN_TOKEN` and `OPENMAPX_DISABLE_LOCALHOST_AUTH` are removed.

`openmapx ext browse`, `list`, `retained`, `prereleases` and `recover` take `--session-file <path>`. Supply a private file you own, mode `0600`, with one link, containing only a signed-in full administrator's Better Auth session cookie. The cookie goes only to the HTTPS API origin, `https://DOMAIN` unless `--api-origin` names another, and
redirects are refused. `--allow-loopback-http` permits plain HTTP to a loopback
origin for development; changing requests then need that origin in the API's
`CORS_ORIGIN`, as the development `apps/api/.env.example` now lists
`http://127.0.0.1:3001`. `OPENMAPX_API_URL` and `API_URL` are no longer read, so
the default `http://localhost:3001` destination is gone. A missing `DOMAIN` or
an origin without a scheme is now reported as such instead of as an
unavailable API.

## Who is affected

Operators who use `pnpm openmapx ext` or scripts that call admin endpoints with
the local-admin header.

## Required action

Remove `OPENMAPX_LOCAL_ADMIN_TOKEN` and `OPENMAPX_DISABLE_LOCALHOST_AUTH` from `infra/docker/.env`. Use a session only for the commands listed above. Run extension previews and lifecycle changes directly on the host. See the [CLI reference](../docs/docs/developer/cli-reference.md#extensions).
