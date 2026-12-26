# syntax=docker/dockerfile:1.29

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base
# Read the pnpm version directly from the repo root package.json to ensure
# lockfile resolution stays reproducible across local and CI Docker builds.
COPY package.json /tmp/package.json
# Node images no longer bundle Corepack, which checks the pnpm tarball against
# the hash in packageManager.
RUN npm install --global corepack@0.37.0 && \
    corepack enable && \
    corepack prepare "$(node -e "console.log(require('/tmp/package.json').packageManager)")" --activate && \
    pnpm --version

# Install dependencies
FROM base AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
# pnpm checks every patched dependency's file hash, installed here or not.
COPY patches/ patches/
COPY packages/command-palette/package.json packages/command-palette/
COPY packages/core/package.json packages/core/
COPY packages/extension-contracts/package.json packages/extension-contracts/
COPY packages/hey-api-client-fetch/package.json packages/hey-api-client-fetch/
COPY packages/i18n/package.json packages/i18n/
COPY packages/air-quality/package.json packages/air-quality/
COPY packages/integration-framework/package.json packages/integration-framework/
COPY packages/mangrove-client/package.json packages/mangrove-client/
COPY packages/mangrove-react/package.json packages/mangrove-react/
COPY packages/mobility-core/package.json packages/mobility-core/
COPY packages/navigation-session/package.json packages/navigation-session/
COPY packages/ev-charge-planner/package.json packages/ev-charge-planner/
COPY packages/mobility-formats/package.json packages/mobility-formats/
COPY packages/entur-client/package.json packages/entur-client/
COPY packages/otp-client/package.json packages/otp-client/
COPY packages/noaa-coops-data/package.json packages/noaa-coops-data/
COPY packages/ourairports-data/package.json packages/ourairports-data/
COPY packages/open-landmarks-client/package.json packages/open-landmarks-client/
COPY packages/place-ids/package.json packages/place-ids/
COPY packages/presets/package.json packages/presets/
COPY packages/provider-kit/package.json packages/provider-kit/
COPY packages/brands/package.json packages/brands/
COPY packages/transitous-core/package.json packages/transitous-core/
COPY packages/web-sdk/package.json packages/web-sdk/
COPY apps/web/package.json apps/web/
# Keep integration source changes out of the dependency-install cache key.
COPY --parents integrations/*/package.json ./
RUN pnpm install --frozen-lockfile

# Build
FROM base AS builder
WORKDIR /app

# The build needs more heap than Node's default limit allows. This applies to
# the builder stage only; the runtime image keeps Node's own default.
ENV NODE_OPTIONS=--max-old-space-size=5632

COPY --from=deps /app ./

COPY --exclude=*/package.json packages/ packages/
COPY integrations/ integrations/
COPY apps/web/ apps/web/
# The service-worker cache contract is type-checked by Next and verifies its
# public allowlist against the committed API authority document.
COPY apps/api/openapi.json apps/api/openapi.json
COPY tsconfig.base.json ./
COPY turbo.json ./

# Placeholder for packages/core which reads process.env.NEXT_PUBLIC_API_URL
# directly (inlined at build time). Replaced at runtime by docker-entrypoint.sh.
# All other NEXT_PUBLIC_* vars are provided via the EnvProvider React context
# (built server-side from real process.env at request time) and need no placeholders.
ENV NEXT_PUBLIC_API_URL=__NEXT_PUBLIC_API_URL__
ENV NEXT_TELEMETRY_DISABLED=1

WORKDIR /app/apps/web
# Compile independently of deployment identity. Source/dependency changes still
# invalidate Next; a new SHA alone only repeats the small SW/assets stamp.
RUN pnpm build:app
ARG SW_BUILD_ID=
ENV SW_BUILD_ID=$SW_BUILD_ID
RUN pnpm build:deploy

# Production image
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# The base's BusyBox (busybox, busybox-binsh, ssl_client) 1.38.0-r13 fixes
# CVE-2026-38754 and CVE-2026-124747. A build can restore this layer from the
# build cache with the packages it held then. The version floor checked after
# the upgrade changes this instruction, which keeps such a layer from being
# reused; it also fails the build on a mirror that doesn't have the fix yet.
RUN apk upgrade --no-cache busybox busybox-binsh ssl_client && \
    busybox="$(apk query --fields version busybox)" && busybox="${busybox#Version: }" && \
    test -n "$busybox" && test "$(apk version -t "$busybox" 1.38.0-r13)" != "<" && \
    addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs && \
    rm -rf /usr/local/lib/node_modules/npm && \
    rm -f /usr/local/bin/npm /usr/local/bin/npx

COPY --from=builder --chown=nextjs:nodejs /app/apps/web/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/public ./apps/web/public
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

USER nextjs
EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"
ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["node", "apps/web/server.js"]
