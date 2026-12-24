# Build the OpenMapX documentation (Docusaurus) and serve it from nginx.
#
# The build context is `docs/` only — this package is a self-contained pnpm
# workspace (its own pnpm-workspace.yaml + pnpm-lock.yaml), fully decoupled from
# the monorepo workspace and the app build.
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /app
COPY package.json /tmp/package.json
# Node images no longer bundle Corepack, which checks the pnpm tarball against
# the hash in packageManager.
RUN npm install --global corepack@0.37.0 && \
    corepack enable && \
    corepack prepare "$(node -e "console.log(require('/tmp/package.json').packageManager)")" --activate && \
    pnpm --version
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches/ patches/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm typecheck && pnpm build

FROM nginx:1.31.11-alpine@sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8
# The image's BusyBox (busybox, busybox-binsh, ssl_client) 1.37.0-r35 fixes
# CVE-2026-38754 and CVE-2026-124747, and zlib 1.4-r0 fixes CVE-2026-4738. A
# build can restore this layer from the build cache with the packages it held
# then. The version floors checked after the upgrade change this instruction,
# which keeps such a layer from being reused; they also fail the build on a
# mirror that doesn't have the fixes yet.
RUN apk upgrade --no-cache busybox busybox-binsh ssl_client zlib && \
    busybox="$(apk query --fields version busybox)" && busybox="${busybox#Version: }" && \
    test -n "$busybox" && test "$(apk version -t "$busybox" 1.37.0-r35)" != "<" && \
    zlib="$(apk query --fields version zlib)" && zlib="${zlib#Version: }" && \
    test -n "$zlib" && test "$(apk version -t "$zlib" 1.4-r0)" != "<"
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/build /usr/share/nginx/html
EXPOSE 80
