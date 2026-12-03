# syntax=docker/dockerfile:1.20

FROM node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS base
# Read the pnpm version directly from the repo root package.json to ensure
# lockfile resolution stays reproducible across local and CI Docker builds.
COPY package.json /tmp/package.json
RUN corepack enable && \
    corepack prepare "$(node -e "console.log(require('/tmp/package.json').packageManager)")" --activate && \
    pnpm --version

# Install all dependencies (for building)
FROM base AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
# pnpm checks every patched dependency's file hash, installed here or not.
COPY patches/ patches/
COPY packages/core/package.json packages/core/
COPY packages/extension-contracts/package.json packages/extension-contracts/
COPY packages/db-schema/package.json packages/db-schema/
COPY packages/hardlinks/package.json packages/hardlinks/
COPY packages/mobility-core/package.json packages/mobility-core/
COPY packages/ev-charge-planner/package.json packages/ev-charge-planner/
COPY packages/motis-feed-proxy-config/package.json packages/motis-feed-proxy-config/
COPY packages/mobility-formats/package.json packages/mobility-formats/
COPY packages/entur-client/package.json packages/entur-client/
COPY packages/otp-client/package.json packages/otp-client/
COPY packages/hey-api-client-fetch/package.json packages/hey-api-client-fetch/
COPY packages/i18n/package.json packages/i18n/
COPY packages/transitous-core/package.json packages/transitous-core/
COPY packages/air-quality/package.json packages/air-quality/
COPY packages/integration-framework/package.json packages/integration-framework/
COPY packages/integration-sdk/package.json packages/integration-sdk/
COPY packages/mangrove-client/package.json packages/mangrove-client/
COPY packages/noaa-coops-data/package.json packages/noaa-coops-data/
COPY packages/openconditions-contrib-client/package.json packages/openconditions-contrib-client/
COPY packages/ourairports-data/package.json packages/ourairports-data/
COPY packages/open-landmarks-client/package.json packages/open-landmarks-client/
COPY packages/place-ids/package.json packages/place-ids/
COPY packages/presets/package.json packages/presets/
COPY packages/provider-kit/package.json packages/provider-kit/
COPY packages/brands/package.json packages/brands/
COPY apps/api/package.json apps/api/
# Keep integration source changes out of the dependency-install cache key.
COPY --parents integrations/*/package.json ./
RUN pnpm install --frozen-lockfile

# Install production dependencies only (for runtime)
FROM base AS prod-deps
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY patches/ patches/
COPY packages/core/package.json packages/core/
COPY packages/extension-contracts/package.json packages/extension-contracts/
COPY packages/db-schema/package.json packages/db-schema/
COPY packages/hardlinks/package.json packages/hardlinks/
COPY packages/mobility-core/package.json packages/mobility-core/
COPY packages/ev-charge-planner/package.json packages/ev-charge-planner/
COPY packages/motis-feed-proxy-config/package.json packages/motis-feed-proxy-config/
COPY packages/mobility-formats/package.json packages/mobility-formats/
COPY packages/entur-client/package.json packages/entur-client/
COPY packages/otp-client/package.json packages/otp-client/
COPY packages/hey-api-client-fetch/package.json packages/hey-api-client-fetch/
COPY packages/i18n/package.json packages/i18n/
COPY packages/transitous-core/package.json packages/transitous-core/
COPY packages/air-quality/package.json packages/air-quality/
COPY packages/integration-framework/package.json packages/integration-framework/
COPY packages/integration-sdk/package.json packages/integration-sdk/
COPY packages/mangrove-client/package.json packages/mangrove-client/
COPY packages/noaa-coops-data/package.json packages/noaa-coops-data/
COPY packages/openconditions-contrib-client/package.json packages/openconditions-contrib-client/
COPY packages/ourairports-data/package.json packages/ourairports-data/
COPY packages/open-landmarks-client/package.json packages/open-landmarks-client/
COPY packages/place-ids/package.json packages/place-ids/
COPY packages/presets/package.json packages/presets/
COPY packages/provider-kit/package.json packages/provider-kit/
COPY packages/brands/package.json packages/brands/
COPY apps/api/package.json apps/api/
# Keep integration source changes out of the dependency-install cache key.
COPY --parents integrations/*/package.json ./
# The install and targeted pnpm-store pruning intentionally share a layer;
# changing WORKDIR here would make the unpruned dependencies part of the image.
# hadolint ignore=DL3003
RUN pnpm install --frozen-lockfile --prod --ignore-scripts && \
    cd node_modules/.pnpm && \
    rm -rf next@* @next+swc* prisma@* @prisma+* sharp@* @img+sharp* \
           @electric-sql+pglite* @rolldown+binding* \
           lightningcss* drizzle-kit@* effect@* typescript@* image-size@*
# Note: esbuild and @esbuild/* are kept because tsx pulls esbuild at runtime
# to strip TypeScript types on-the-fly during dynamic integration imports.
# image-size is only pulled into the shared pnpm store through Metro's mobile
# toolchain; neither the API nor its runtime-loaded integrations use Metro.

# Build (type-check + bundle)
FROM base AS builder
WORKDIR /app

# The build needs more heap than Node's default limit allows. This applies to
# the builder stage only; the runtime image keeps Node's own default.
ENV NODE_OPTIONS=--max-old-space-size=5632

COPY --from=deps /app ./

COPY --exclude=*/package.json packages/ packages/
COPY integrations/ integrations/
COPY apps/api/ apps/api/
COPY tsconfig.base.json ./
COPY turbo.json ./

WORKDIR /app/apps/api
# The dependency stage already installed the reviewed lockfile with --frozen-lockfile.
# pnpm otherwise performs an implicit, unfrozen install after workspace COPYs,
# mutating the lockfile the image was built from.
RUN --network=none pnpm --config.verify-deps-before-run=false build

# Production image
FROM node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS runner
WORKDIR /app

# curl is required by the container healthcheck (generated from
# services/api/service.json — docker compose healthcheck runs
# `curl -fs http://localhost:3001/health`). Alpine ships wget but not curl,
# so we install it explicitly. ca-certificates gives node outgoing HTTPS.
#
# git is required by the community integration installer, which clones
# allowlisted Git URLs from inside the API container. Those clones are
# bounded by time, entry count, size, path length, and file type, and the URL is
# validated to a credential-free allowlisted host before `git` runs. Community
# service repositories are fetched by the operations agent instead.
#
# The Docker CLI is deliberately ABSENT. Every host effect the admin GUI
# triggers is now a typed operation sent to the private operations agent, which
# is the only component that holds the Docker socket. Shipping the CLI here
# would hand a compromised API the tooling for host control the moment any
# socket became reachable.
# The pinned base predates Alpine's OpenSSL fix for CVE-2026-14456. git
# 2.54.1-r0 fixes CVE-2026-105437, CVE-2026-111760 and CVE-2026-114466, and git
# pulls in libexpat; 2.10.0-r0 fixes CVE-2026-117610 and CVE-2026-118370.
# curl pulls in brotli-libs; 1.2.1-r0 fixes CVE-2026-111497. curl and libcurl
# 8.23.0-r0 fix CVE-2026-92392. The base's BusyBox (busybox, busybox-binsh,
# ssl_client) 1.37.0-r32 fixes CVE-2026-140044. `apk add` alone is not enough: a release build
# can restore this layer from the registry build cache with the packages it
# held then. The version floors checked after the upgrade change this
# instruction, which keeps such a layer from being reused; they also fail the
# build on a mirror that doesn't have the fixes yet.
#
# tini runs as PID 1 and forwards signals to Node. The event-loop watchdog ends
# a frozen API with SIGKILL from a worker thread, and the kernel ignores a
# SIGKILL a PID namespace's init sends itself.
RUN apk add --no-cache curl ca-certificates git tini && \
    apk upgrade --no-cache libcrypto3 libssl3 libexpat brotli-libs curl libcurl git git-init-template \
      busybox busybox-binsh ssl_client && \
    busybox="$(apk query --fields version busybox)" && busybox="${busybox#Version: }" && \
    test -n "$busybox" && test "$(apk version -t "$busybox" 1.37.0-r32)" != "<" && \
    libcurl="$(apk query --fields version libcurl)" && libcurl="${libcurl#Version: }" && \
    test -n "$libcurl" && test "$(apk version -t "$libcurl" 8.23.0-r0)" != "<" && \
    libexpat="$(apk query --fields version libexpat)" && libexpat="${libexpat#Version: }" && \
    test -n "$libexpat" && test "$(apk version -t "$libexpat" 2.10.0-r0)" != "<" && \
    git="$(apk query --fields version git)" && git="${git#Version: }" && \
    test -n "$git" && test "$(apk version -t "$git" 2.54.1-r0)" != "<" && \
    rm -rf /usr/local/lib/node_modules/npm && \
    rm -f /usr/local/bin/npm /usr/local/bin/npx

ENV NODE_ENV=production
ENV PORT=3001
# findRepoRoot() walks up for pnpm-workspace.yaml/turbo.json — neither exists
# in the runner image. Short-circuit to /app (where apps/, packages/,
# integrations/ live, everything the runtime reads from the repo tree).
ENV OPENMAPX_ROOT_DIR=/app

# Root + API node_modules
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps/api/node_modules ./apps/api/node_modules

# Source packages needed at runtime by integration code. We need both the
# source .ts files (for tsx to load dynamically) AND each package's own
# node_modules (pnpm symlinks to its declared deps — Node resolves from the
# .ts file's location upward, so `@better-auth/passkey` imported from
# packages/core must be reachable via packages/core/node_modules).
COPY packages/core/ packages/core/
COPY packages/extension-contracts/ ./packages/extension-contracts/
COPY --from=prod-deps /app/packages/extension-contracts/node_modules ./packages/extension-contracts/node_modules
COPY packages/i18n/ packages/i18n/
COPY packages/db-schema/ packages/db-schema/
COPY packages/hardlinks/ packages/hardlinks/
COPY packages/mobility-core/ packages/mobility-core/
COPY packages/ev-charge-planner/ packages/ev-charge-planner/
COPY packages/mobility-formats/ packages/mobility-formats/
COPY packages/entur-client/ packages/entur-client/
COPY packages/otp-client/ packages/otp-client/
COPY packages/motis-feed-proxy-config/ packages/motis-feed-proxy-config/
COPY packages/hey-api-client-fetch/ packages/hey-api-client-fetch/
COPY packages/air-quality/ packages/air-quality/
COPY packages/integration-framework/ packages/integration-framework/
COPY packages/integration-sdk/ packages/integration-sdk/
COPY packages/mangrove-client/ packages/mangrove-client/
COPY packages/noaa-coops-data/ packages/noaa-coops-data/
COPY packages/openconditions-contrib-client/ packages/openconditions-contrib-client/
COPY packages/ourairports-data/ packages/ourairports-data/
COPY packages/open-landmarks-client/ packages/open-landmarks-client/
COPY packages/place-ids/ packages/place-ids/
COPY packages/presets/ packages/presets/
COPY packages/provider-kit/ packages/provider-kit/
COPY packages/brands/ packages/brands/
COPY --from=prod-deps /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=prod-deps /app/packages/i18n/node_modules ./packages/i18n/node_modules
COPY --from=prod-deps /app/packages/db-schema/node_modules ./packages/db-schema/node_modules
COPY --from=prod-deps /app/packages/mobility-core/node_modules ./packages/mobility-core/node_modules
COPY --from=prod-deps /app/packages/ev-charge-planner/node_modules ./packages/ev-charge-planner/node_modules
COPY --from=prod-deps /app/packages/mobility-formats/node_modules ./packages/mobility-formats/node_modules
COPY --from=prod-deps /app/packages/entur-client/node_modules ./packages/entur-client/node_modules
COPY --from=prod-deps /app/packages/otp-client/node_modules ./packages/otp-client/node_modules
COPY --from=prod-deps /app/packages/air-quality/node_modules ./packages/air-quality/node_modules
COPY --from=prod-deps /app/packages/integration-framework/node_modules ./packages/integration-framework/node_modules
COPY --from=prod-deps /app/packages/integration-sdk/node_modules ./packages/integration-sdk/node_modules
COPY --from=prod-deps /app/packages/mangrove-client/node_modules ./packages/mangrove-client/node_modules
COPY --from=prod-deps /app/packages/noaa-coops-data/node_modules ./packages/noaa-coops-data/node_modules
COPY --from=prod-deps /app/packages/openconditions-contrib-client/node_modules ./packages/openconditions-contrib-client/node_modules
COPY --from=prod-deps /app/packages/ourairports-data/node_modules ./packages/ourairports-data/node_modules
COPY --from=prod-deps /app/packages/open-landmarks-client/node_modules ./packages/open-landmarks-client/node_modules
COPY --from=prod-deps /app/packages/presets/node_modules ./packages/presets/node_modules
COPY --from=prod-deps /app/packages/provider-kit/node_modules ./packages/provider-kit/node_modules
COPY --from=prod-deps /app/packages/brands/node_modules ./packages/brands/node_modules

# The API and packages/core import @openmapx/transitous-core for transit feed
# credentials and MOTIS build artifacts.
COPY packages/transitous-core/ packages/transitous-core/
COPY --from=prod-deps /app/packages/transitous-core/node_modules ./packages/transitous-core/node_modules

# Integrations with pnpm-resolved node_modules (manifests + code + deps)
COPY --from=prod-deps /app/integrations ./integrations
COPY integrations/ integrations/

# Service manifests are read at runtime by the API service registry. They are
# not needed for the bundle itself, but without them self-hosted containers
# cannot resolve integration `requires:` entries or render compose previews.
COPY services/ services/

# API build output
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/api/src/db/migrations ./apps/api/dist/db/migrations
COPY apps/api/package.json ./apps/api/

# tsx resolves tsconfig paths + .js → .ts at runtime. We ship:
#   - tsconfig.base.json: root config that apps/api/tsconfig.json and
#     packages/*/tsconfig.json extend (defines `@integrations/*` path alias)
#   - apps/api/tsconfig.json: extends the base + adds api-specific options
#   - packages/core/tsconfig.json: extends the base, resolved from packages/core
# These are needed because dist/server.js (bundled) dynamically loads:
#   - /app/integrations/<id>/index.ts — .ts, often imports from ./provider.js
#   - /app/packages/core/src/index.ts — .ts, compiled under its own tsconfig
COPY tsconfig.base.json ./
COPY apps/api/tsconfig.json ./apps/api/
COPY packages/core/tsconfig.json ./packages/core/

# Compose runs the API as the deployment's user (`user: "${UID}:${GID}"`),
# whatever its uid; `node` is only the image's default. /app stays root-owned
# and read-only to the process. A root API process was the difference between
# "compromised service" and "compromised container" for every remaining mount.
#
# The API writes bind mounts the host creates for that user, and one named
# volume, which Docker seeds with the owner and mode of this directory:
# root-owned, world-writable and sticky, like /tmp, so the API's uid creates
# its own 0700 directory inside (see private-volume-directory.ts). Only the
# API mounts it.
RUN mkdir -p /app/custom_integrations \
      /var/lib/openmapx/erasure /var/lib/openmapx/runtime /app/infra/docker/.runtime-recovery && \
    chmod 1777 /app/infra/docker/.runtime-recovery
USER node

WORKDIR /app/apps/api
EXPOSE 3001
ENTRYPOINT ["/sbin/tini", "--"]
# `--import tsx/esm` activates the tsx loader for all subsequent imports,
# including the dynamic integration loader's runtime imports of .ts files.
CMD ["node", "--import", "tsx/esm", "dist/server.js"]
