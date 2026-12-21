# Build from services/geors. The release image carries neither Cargo nor its cache.
ARG TOOLCHAIN=rust@sha256:47145dcd375f5f2a29b245a79009b5a341c6001cf42e9bff5f5e5ab9f4abf16a
FROM ${TOOLCHAIN} AS build
WORKDIR /engine
COPY engine/Cargo.toml engine/Cargo.lock engine/start.sh ./
COPY engine/src/ src/
RUN mkdir -p /data && bash start.sh build-only

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
COPY --from=build --chmod=0555 /data/server /usr/local/bin/openmapx-geors
COPY --from=build /engine/start.sh /engine/start.sh
USER 65534:65534
ENTRYPOINT ["/bin/bash", "/engine/start.sh"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=6h CMD ["/bin/bash", "/engine/start.sh", "health"]
