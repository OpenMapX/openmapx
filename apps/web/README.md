# OpenMapX web application

This workspace contains the OpenMapX map UI. It is a Next.js 16 App Router application built with React 19, MapLibre GL JS 6, MUI 9, Zustand, TanStack Query, next-intl, and Serwist. It is designed to run with `apps/api`; some providers, including [OpenFreeMap](../../docs/docs/guides/map-tiles.md), receive requests directly from the browser.

## Develop

Follow the [development setup guide](../../docs/docs/developer/development-setup.md) from the repository root. It covers the database and cache, environment files, schema initialization, and both application processes.

To run only this app, use `pnpm --filter @openmapx/web dev --hostname 127.0.0.1`. The web app defaults to `NEXT_PUBLIC_API_URL=http://localhost:3001`; see `.env.example` for map style, tile, traffic, and legal-page settings. Set [MapTiler geocoding credentials](../../docs/docs/guides/geocoders.md) on the server. Keep API keys out of browser environment variables.

## Useful paths

- `src/app/` — App Router pages, layouts, admin surfaces, and legal pages
- `src/components/map/` — MapLibre map shell, layers, viewers, and controls
- `src/components/navigation/` — ground and transit navigation UI
- `src/components/panels/` — directions, places, saved places, and detail panels
- `src/lib/` — environment parsing, map helpers, navigation logic, and caches
- `src/sw.ts` — Serwist service worker
- `public/` — static and generated runtime assets

Built-in integration frontends are imported from the repository-level `integrations/` workspace. See [map overlays](../../docs/docs/developer/integration-system.md#map-overlays) for built-in slots and the [web SDK](../../docs/docs/developer/building-an-external-extension.md#web-code) for installed extensions. Shared state, API hooks, and domain types live in `@openmapx/core`; translations live in `@openmapx/i18n`.

## Check and build

```bash
pnpm lint
pnpm check-types
pnpm test --project 'web*'
pnpm --filter @openmapx/web build
```

The production build uses Next.js standalone output and then builds the service worker and copies static assets into the standalone tree. Start that output with `pnpm --filter @openmapx/web start`.

## PWA cache boundary

The service worker never stores navigation responses. Every document request is `NetworkOnly`; when the network is unavailable it may return only the separately installed, credential-free `/offline` page. It never looks up the requested URL in Cache Storage, including with query parameters ignored.

Cache Storage remains available for immutable Next.js assets, map styles and tiles, versioned MapLibre runtime modules, explicitly enabled recent public map data, and offline-package glyphs. PMTiles archives remain in OPFS/IndexedDB. Private API responses and authenticated documents are network-only and are never written to Cache Storage, so authentication and locale transitions have no rollout cache to purge.

See the root `README.md`, `CONTRIBUTING.md`, and `docs/docs/developer/` for the full architecture and contribution conventions.
