# syntax=docker/dockerfile:1.20

FROM node:24.22.2-alpine@sha256:a34ab6d7f6f4813f4d0c5469d74685604b962fbdbf5793a7bc7b4998ecb867c8 AS base
COPY package.json /tmp/package.json
RUN corepack enable && \
    corepack prepare "$(node -e "console.log(require('/tmp/package.json').packageManager)")" --activate && \
    pnpm --version

FROM base AS deps
WORKDIR /app
ENV HUSKY=0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
# pnpm checks every patched dependency's file hash, installed here or not.
COPY patches/ patches/
# Only the workspace packages the agent and its fixed CLI reach. Manifests stay
# separate from source, so a source edit keeps the dependency install cached.
COPY --parents \
    packages/air-quality/package.json \
    packages/cli/package.json \
    packages/core/package.json \
    packages/extension-contracts/package.json \
    packages/hardlinks/package.json \
    packages/hey-api-client-fetch/package.json \
    packages/integration-framework/package.json \
    packages/mobility-core/package.json \
    packages/mobility-formats/package.json \
    packages/motis-feed-proxy-config/package.json \
    packages/place-ids/package.json \
    packages/transitous-core/package.json \
    ./
COPY apps/ops-agent/package.json apps/ops-agent/
RUN pnpm install --frozen-lockfile

# Bundles the agent, its configuration helper and its fixed CLI, with the workspace
# code they reach, into dist/. The release planner fingerprints this bundle;
# release builds pass its digest so a different bundle fails the build.
FROM deps AS bundle
WORKDIR /app
COPY --parents \
    packages/air-quality/ \
    packages/cli/ \
    packages/core/ \
    packages/extension-contracts/ \
    packages/hardlinks/ \
    packages/hey-api-client-fetch/ \
    packages/integration-framework/ \
    packages/mobility-core/ \
    packages/mobility-formats/ \
    packages/motis-feed-proxy-config/ \
    packages/place-ids/ \
    packages/transitous-core/ \
    ./
COPY apps/ops-agent/ apps/ops-agent/
# The bundle embeds every built-in service and integration manifest, the files
# those services mount (scripts/service-files.mjs lists them), the release's
# catalog pins and the .env.example openmapx init copies: the agent and its
# CLI run the release's, not the host checkout's.
COPY --parents \
    services/data-manager/src/jobs/transitous-feeds-overlay.ts \
    services/data-manager/src/utils/atomic-write.ts \
    integrations/transit-dynamic-registry/ \
    services/*/service.json \
    services/brouter/scripts/ \
    services/dawarich-app/scripts/ \
    services/dawarich-sidekiq/scripts/ \
    services/martin/config/martin.yaml \
    services/motis-feed-proxy/scripts/openmapx-entrypoint.sh \
    services/motis/scripts/openmapx-serve.sh \
    services/otp/config/ \
    services/pelias/config/pelias.json \
    services/postgis/scripts/extension-roles.sh \
    services/postgis/scripts/initdb-extensions.sh \
    services/postgis/scripts/sync-password.sh \
    services/tileserver/config/config.json \
    services/traefik/config/ \
    services/valhalla/config/valhalla.json \
    services/valhalla/scripts/traffic-watchdog.py \
    services/well-known/config/ \
    integrations/*/manifest.json \
    infra/docker/transitous.lock.json \
    infra/docker/gbfs-catalog.lock.json \
    infra/docker/.env.example \
    ./
# The CLI's backup and restore name and compare the database schema by the API
# migration journal of the release they were built with.
COPY apps/api/src/db/migrations/meta/_journal.json apps/api/src/db/migrations/meta/_journal.json
COPY scripts/build-runtime-bundles.mjs scripts/module-specifiers.mjs scripts/
ARG EXPECTED_BUNDLE_DIGEST=
RUN node scripts/build-runtime-bundles.mjs ops-agent --expect "$EXPECTED_BUNDLE_DIGEST"

# Only the installed package directories the bundles load, with the
# node_modules links between them. The bundle build lists them from this same
# install, so a dependency's production or development classification does
# not matter here.
FROM deps AS runtime-packages
COPY scripts/copy-runtime-packages.mjs scripts/
COPY --from=bundle /app/apps/ops-agent/dist/runtime-packages.json /tmp/runtime-packages.json
RUN node scripts/copy-runtime-packages.mjs /tmp/runtime-packages.json /app /runtime

# The runner needs no package manager: starting from the plain Node image keeps
# the pnpm that corepack prepared for the build stages, and its bundled
# dependencies, out of the shipped image.
FROM node:24.22.2-alpine@sha256:a34ab6d7f6f4813f4d0c5469d74685604b962fbdbf5793a7bc7b4998ecb867c8 AS runner
LABEL openmapx.configuration-handoff.version="1"
LABEL openmapx.release-helper.versions="1"
WORKDIR /app
# The pinned base predates Alpine's OpenSSL fix for CVE-2026-14456. curl and
# libcurl 8.23.0-r0 fix CVE-2026-92392.
# git fetches community service repositories into the agent's community store.
# git 2.54.1-r0 fixes CVE-2026-105437, CVE-2026-111760 and CVE-2026-114466.
# It pulls in libexpat; 2.10.0-r0 fixes CVE-2026-117610 and CVE-2026-118370.
# Docker CLI 29.9.3-r0 fixes CVE-2026-116587 and CVE-2026-116591.
# The base's BusyBox (busybox, busybox-binsh, ssl_client) 1.37.0-r32 fixes
# CVE-2026-140044.
# The upgrade runs after the install: `apk upgrade` of a package that isn't
# installed yet does nothing. `apk add` alone is not enough: a release build can
# restore this layer from the registry build cache with the packages it held
# then. The version floors checked after the upgrade change this instruction,
# which keeps such a layer from being reused; they also fail the build on a
# mirror that doesn't have the fixes yet.
# Docker Compose is pinned to one upstream version (any Alpine revision of it),
# checked after the install: service drift compares each container's
# `com.docker.compose.config-hash` label with the hash this Compose computes,
# and treats hashes from other versions as unreadable. Bump it on purpose,
# with a release note.
RUN apk add --no-cache ca-certificates curl docker-cli docker-cli-compose~5.7.2 git tini && \
    apk upgrade --no-cache libcrypto3 libssl3 libexpat curl libcurl docker-cli git git-init-template \
      busybox busybox-binsh ssl_client && \
    busybox="$(apk query --fields version busybox)" && busybox="${busybox#Version: }" && \
    test -n "$busybox" && test "$(apk version -t "$busybox" 1.37.0-r32)" != "<" && \
    docker_cli="$(apk query --fields version docker-cli)" && docker_cli="${docker_cli#Version: }" && \
    test -n "$docker_cli" && test "$(apk version -t "$docker_cli" 29.9.3-r0)" != "<" && \
    compose="$(apk query --fields version docker-cli-compose)" && compose="${compose#Version: }" && \
    test "${compose%-r*}" = 5.7.2 && \
    libcurl="$(apk query --fields version libcurl)" && libcurl="${libcurl#Version: }" && \
    test -n "$libcurl" && test "$(apk version -t "$libcurl" 8.23.0-r0)" != "<" && \
    libexpat="$(apk query --fields version libexpat)" && libexpat="${libexpat#Version: }" && \
    test -n "$libexpat" && test "$(apk version -t "$libexpat" 2.10.0-r0)" != "<" && \
    git="$(apk query --fields version git)" && git="${git#Version: }" && \
    test -n "$git" && test "$(apk version -t "$git" 2.54.1-r0)" != "<" && \
    rm -rf /usr/local/lib/node_modules/npm && \
    rm -f /usr/local/bin/npm /usr/local/bin/npx

ENV NODE_ENV=production
ENV HOME=/home/node
ENV PORT=4300

# The bundles import their npm dependencies by path from the pnpm store, so the
# runner needs the bundles and the store packages they load, and no workspace
# source.
# Assign ownership while copying: a recursive chown afterwards would store a
# second copy of every file in its own layer.
COPY --chown=node:node --from=runtime-packages /runtime/node_modules ./node_modules
COPY --chown=node:node --from=bundle /app/apps/ops-agent/dist ./apps/ops-agent/dist
# Every dependency file the bundles pin must exist among the copied packages.
RUN node -e 'const fs=require("node:fs"),p=require("node:path");const d="/app/apps/ops-agent/dist";const missing=JSON.parse(fs.readFileSync(p.join(d,"runtime-externals.json"),"utf8")).filter((f)=>!fs.existsSync(p.join(d,f)));if(missing.length){console.error("Missing bundle dependencies:",missing);process.exit(1)}'

RUN chown node:node /app && chown -R node:node /home/node
USER node:node

WORKDIR /app/apps/ops-agent
# The fixed CLI must boot without the host's integration source tree. Catch
# eager imports of optional command implementations in the actual runtime image.
RUN node dist/cli.mjs --help > /dev/null
EXPOSE 4300
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD ["curl", "-fsS", "http://127.0.0.1:4300/health"]
# A command's helper that outlives it is reparented to PID 1. tini reaps it:
# Node would leave it a zombie in the command's process group, and the
# contained-process runner waits for that group to empty.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/agent.mjs"]
