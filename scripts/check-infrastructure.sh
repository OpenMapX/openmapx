#!/usr/bin/env bash
set -euo pipefail

readonly ACTIONLINT_IMAGE="rhysd/actionlint@sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667" # v1.7.12
readonly SHELLCHECK_IMAGE="koalaman/shellcheck@sha256:58f379f5dc85dd049c9795f66706745f7cf9c8638f5149f4a5b87c0d42de4149" # v0.12.0
readonly HADOLINT_IMAGE="hadolint/hadolint@sha256:951bcea0b2477d88ccee6bb87c5b089a2f7820e47a0690ad57ba3e1595124d90" # v2.16.1-debian

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly REPO_ROOT
cd "$REPO_ROOT"

docker run --rm -v "$REPO_ROOT:/repo" -w /repo "$ACTIONLINT_IMAGE" -color

docker run --rm -v "$REPO_ROOT:/repo" -w /repo "$SHELLCHECK_IMAGE" \
  apps/web/docker-entrypoint.sh \
  scripts/check-infrastructure.sh \
  scripts/verify-full.sh \
  services/dawarich-app/scripts/openmapx-entrypoint.sh \
  services/dawarich-sidekiq/scripts/openmapx-entrypoint.sh \
  services/motis-feed-proxy/scripts/openmapx-entrypoint.sh \
  services/motis/scripts/openmapx-serve.sh \
  services/postgis/scripts/extension-roles.sh \
  services/postgis/scripts/initdb-extensions.sh \
  services/postgis/scripts/sync-password.sh

docker run --rm -v "$REPO_ROOT:/repo" -w /repo "$HADOLINT_IMAGE" /bin/hadolint \
  apps/api/Dockerfile \
  packages/cli/Dockerfile \
  apps/transitous-runner/Dockerfile \
  apps/web/Dockerfile \
  docs/Dockerfile \
  services/data-manager/Dockerfile
