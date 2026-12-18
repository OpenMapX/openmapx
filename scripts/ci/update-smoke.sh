#!/usr/bin/env bash
# Updates a real installation through a local registry and requires the
# documented behaviour of a self-update and of updates that fail part way.
#
#   scripts/ci/update-smoke.sh
#
# Release N is built from this checkout and pushed to a registry:2 container at
# localhost:5000/openmapx, with a throwaway certificate. Every update is checked
# and applied from the host as an operator does it: the launcher the installed
# release's ops-agent image prints runs `openmapx update check` and then
# `openmapx update apply`, without an administrator session, a receipt or the
# API. The apply runs itself again in the candidate's release, whose CLI runs
# the release helper in its own process; its images and its manifest are
# pulled through the host's Docker daemon, which accepts the certificate for
# localhost. Each apply must name the checked release by its manifest digest
# and by the registry digest its manifest was pushed under, run in a launcher
# container of the candidate's ops-agent image, write the host's control audit
# and leave the API and the operations agent without part in it: no API job,
# no maintenance and no agent-launched release helper. Each apply must end with
# the exit status, the reported end, the terminal message and the audited end
# of the outcome its case expects; a stall fails the case. Every launcher
# container of an apply is followed into its own log, so the candidate's output
# survives its container. Only launcher containers of this instance, running
# the apply's command on its images and started while this run watched, are
# followed or ever stopped: one that already runs refuses the apply, and
# another instance's on the same daemon is left alone.
#
# Each later release is the previous release's images with one more label (a
# new digest each), plus a release manifest. Every case starts from a fresh
# installation of N, selected through the release channel exactly as an
# operator's installation is. Scheduled backups are off, as the notable-places
# refresh is: the host apply leases every service, and a scheduled backup
# running meanwhile would refuse it. Cases that do not depend on the API
# running stop it before the check, so the check and the apply run while it is
# down:
#
#   happy      with the API stopped, `update apply` to N+1 succeeds, every role
#              runs the N+1 image and the operations agent is recreated last.
#              The agent's journal also holds two rows in an operation shape no
#              release accepts, as rows of a release with another operation
#              schema are: one finished configuration apply with the
#              settlement every release reads, one the agent was stopped in.
#              Both agents start on them, the finished row is kept as written
#              and the other fails as needing recovery
#   unhealthy  with the API stopped, N+1's API image fails its health check:
#              the update does not succeed, nothing after the API and not the
#              agent is recreated, `openmapx update status` reports
#              rolled_back, and agent N, started again, leaves `openmapx
#              control status` settled
#
# UPDATE_SMOKE_LIFECYCLE=1 adds these cases, which take long enough that only
# the nightly and manually dispatched runs set it:
#
#   migration                  with the API stopped, N+1's API image carries one
#                              more migration; the helper applies it, the
#                              apply is killed while the candidate soaks the
#                              replaced services, and `openmapx update finish`
#                              through the launcher takes over its lease and
#                              commits: N+1 runs at its head
#   failing_migration          the extra migration raises: the update ends
#                              contained, API N runs again, nothing else was
#                              replaced and the original generation is current
#   slow_migration             with the API stopped, the migration takes six
#                              minutes, longer than the API's health window;
#                              the update succeeds
#   unhealthy_after_migration  with the pre-update backup, the migration commits
#                              and API N+1 is unhealthy: the apply ends partial
#                              by itself and leaves the update open, the web
#                              app's /update-status reports the failure, and
#                              `openmapx update revert --yes` brings back API N
#                              on N's schema while the API is down
#   definition_change          with the API stopped, N+1 changes a
#                              release-pinned service's definition and an
#                              engine's image pin: both run afterwards and
#                              nothing is drifted; `openmapx update status`,
#                              run through the launcher N+1's ops-agent image
#                              prints, reports the update committed
#   postgres_major             with the API stopped, N+1 pins a PostGIS image of
#                              the next PostgreSQL major against the 18 volume:
#                              the service is held on its image and its
#                              container kept, engine-data-format:postgis is
#                              raised, and only the guard's probe ever starts
#                              the new image
#   real_previous_release      N is the published stable release from GHCR and
#                              N+1 this checkout's build, applied through the
#                              stable release's launcher; skipped only while
#                              UPDATE_SMOKE_PRELAUNCH=1 and the registry
#                              reports release-manifest:stable as unknown
#
# Docker reaches a registry at 127.0.0.1 without a trusted certificate, and a
# reference without a port matches the service manifests' image pattern, which
# a localhost:5000 reference does not. Engine images a later release pins are
# therefore pushed to a second registry on 127.0.0.1:443 before the case
# installs N, and that registry is removed before Traefik takes the port. Each
# pushed image keeps its repository digest, so the release can pin it.
#
# The script reuses scripts/ci/install-smoke.sh (sourced) and is as destructive:
# it removes the compose project "openmapx", the registry containers and every
# ignored file under infra/docker. Run it on a Linux host with Docker Engine.
#
# An administrator session is still created on N: only the checks after an
# update read the API (attention items, drift, extensions) and the diagnostics.
#
# UPDATE_SMOKE_CASES selects cases (default: happy and unhealthy, followed by
# the lifecycle cases when UPDATE_SMOKE_LIFECYCLE=1, in the order above).
# UPDATE_SMOKE_INCOMPATIBLE_EXTENSION names an extension for one more case, run
# after the selected ones. The update holds incompatible code back and leaves
# services running for the operator to disable. Empty or unset skips it.
# INSTALL_SMOKE_SKIP_BUILD=1 reuses images already tagged as the manifests name them.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/ci/install-smoke.sh
source "$root/scripts/ci/install-smoke.sh"

registry_name="openmapx-update-smoke-registry"
registry_image="registry:2.8.3"
registry="localhost:5000/openmapx"
loopback_registry_name="openmapx-update-smoke-loopback-registry"
loopback_registry="127.0.0.1/openmapx-update-smoke"
release_counter=0
# A release's sourceSequence is this plus its counter.
release_sequence_base=1000
registry_certs=""
update_timeout_seconds="${UPDATE_SMOKE_UPDATE_TIMEOUT_SECONDS:-1200}"
# Update and restore publish a complete release, including the optional runner.
built_services+=(transitous-runner)
api_migrations_dir="/app/apps/api/dist/db/migrations"
ops_agent_assets_dir="/app/apps/ops-agent/dist/assets"
default_cases="happy unhealthy"
if [[ "${UPDATE_SMOKE_LIFECYCLE:-}" == 1 ]]; then
  default_cases+=" migration failing_migration slow_migration unhealthy_after_migration"
  default_cases+=" definition_change postgres_major real_previous_release"
fi
cases="${UPDATE_SMOKE_CASES:-$default_cases}"

registry_up() {
  curl --fail --silent --max-time 5 --cacert "$registry_certs/registry.crt" \
    https://localhost:5000/v2/ >/dev/null
}

start_registry() {
  step "Start the local registry"
  docker rm --force "$registry_name" >/dev/null 2>&1 || true
  registry_certs="$work/registry-certs"
  mkdir -p "$registry_certs"
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost \
    -addext "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1" \
    -keyout "$registry_certs/registry.key" -out "$registry_certs/registry.crt" 2>/dev/null ||
    fail "could not create the registry certificate"
  # The registry runs as root and reads the key through its mount.
  chmod 644 "$registry_certs/registry.key"
  # Host networking, so the agent's network gateway reaches it on port 5000.
  docker run --detach --name "$registry_name" --network host \
    --volume "$registry_certs:/certs:ro" \
    --env REGISTRY_HTTP_TLS_CERTIFICATE=/certs/registry.crt \
    --env REGISTRY_HTTP_TLS_KEY=/certs/registry.key \
    "$registry_image" >/dev/null
  local deadline=$((SECONDS + 60))
  until registry_up; do
    ((SECONDS < deadline)) || fail "the local registry did not answer"
    sleep 1
  done
}

# Starts the registry at 127.0.0.1:443 (see the top of this file). The project
# must not run: Traefik publishes port 443.
start_loopback_registry() {
  step "Start the loopback registry"
  stop_loopback_registry
  [[ -z "$(project_containers)" ]] || fail "the project still runs and holds port 443"
  docker run --detach --name "$loopback_registry_name" --network host \
    --volume "$registry_certs:/certs:ro" \
    --env REGISTRY_HTTP_ADDR=127.0.0.1:443 \
    --env REGISTRY_HTTP_TLS_CERTIFICATE=/certs/registry.crt \
    --env REGISTRY_HTTP_TLS_KEY=/certs/registry.key \
    "$registry_image" >/dev/null || fail "could not start the loopback registry"
  local deadline=$((SECONDS + 60))
  until curl --fail --silent --max-time 5 --cacert "$registry_certs/registry.crt" \
    https://127.0.0.1/v2/ >/dev/null; do
    ((SECONDS < deadline)) || fail "the loopback registry did not answer"
    sleep 1
  done
}

stop_loopback_registry() { docker rm --force "$loopback_registry_name" >/dev/null 2>&1 || true; }

# Builds the Dockerfile on stdin, pushes it to the loopback registry as
# <name>:update-smoke and prints "<image> <tag> <digest>", the fields a service
# manifest pins it by.
push_loopback_image() {
  local name="$1" reference output digest
  reference="$loopback_registry/$name:update-smoke"
  docker build --quiet --tag "$reference" - >/dev/null || fail "could not build $reference"
  output="$(docker push "$reference")" || fail "could not push $reference"
  digest="$(grep -oE 'digest: sha256:[a-f0-9]{64}' <<<"$output" | head -1 | cut -d' ' -f2)"
  [[ -n "$digest" ]] || fail "no digest for $reference"
  echo "$loopback_registry/$name update-smoke $digest"
}

# Pushes one engine image derived from the image a service runs today, with
# the Dockerfile lines given, and sets engine_image, engine_tag, engine_digest
# and engine_id to it. It stops the project first, so the case installs N
# afterwards.
engine_image=""
engine_tag=""
engine_digest=""
engine_id=""
derive_engine_image() {
  local service="$1" lines="$2" pinned pushed
  step "Derive an image of $service for the next release"
  reset_project
  start_loopback_registry
  pinned="$(manifest_image "$service")"
  pushed="$(printf 'FROM %s\nLABEL org.openmapx.update-smoke.engine=%s\n%s\n' "$pinned" "$service" "$lines" |
    push_loopback_image "$service")" || fail "could not push the derived image of $service"
  stop_loopback_registry
  read -r engine_image engine_tag engine_digest <<<"$pushed"
  [[ -n "$engine_digest" ]] || fail "the derived image of $service has no digest"
  engine_id="$(docker image inspect --format '{{.Id}}' "$engine_image@$engine_digest")" ||
    fail "the derived image of $service is not on the host by its digest"
}

# The operations agent's container as it runs now; an update replaces it.
agent_container() {
  docker ps --quiet --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=ops-agent" | head -1
}

# Pushes an image under a tag and prints its repository digest reference.
push_image() {
  local source="$1" name="$2" tag="$3" output digest
  docker tag "$source" "$registry/$name:$tag"
  output="$(docker push "$registry/$name:$tag")"
  digest="$(grep -oE 'digest: sha256:[a-f0-9]{64}' <<<"$output" | head -1 | cut -d' ' -f2)"
  [[ -n "$digest" ]] || fail "no digest for $registry/$name:$tag"
  echo "$registry/$name@$digest"
}

# Publishes the next release and points the followed channel (main) at it.
# Each image derives from the previous release's image; a Dockerfile fragment
# per image name can be added through EXTRA_<name> (dashes as underscores),
# built with the directory CONTEXT_<name> as its context when that is set.
# MIGRATION_HEAD names a JSON file with the release's databaseMigrationHead;
# without it the head is this checkout's newest migration.
publish_release() {
  release_counter=$((release_counter + 1))
  local release="update-smoke-r$release_counter" name base extra context var refs=()
  step "Publish release $release"
  for name in "${built_services[@]}"; do
    if ((release_counter == 1)); then
      # The image this checkout built for the pinned service of that name.
      base="$(manifest_image "$name")"
    else
      base="$registry/$name:update-smoke-r$((release_counter - 1))"
    fi
    var="EXTRA_${name//-/_}"
    extra="${!var:-}"
    var="CONTEXT_${name//-/_}"
    context="${!var:-}"
    if [[ -n "$context" ]]; then
      printf 'FROM %s\nLABEL org.openmapx.update-smoke.release=%s\n%s\n' "$base" "$release" "$extra" |
        docker build --quiet --tag "openmapx-update-smoke/$name:$release" --file - "$context" >/dev/null ||
        fail "could not build the $name image of $release"
    else
      printf 'FROM %s\nLABEL org.openmapx.update-smoke.release=%s\n%s\n' "$base" "$release" "$extra" |
        docker build --quiet --tag "openmapx-update-smoke/$name:$release" - >/dev/null ||
        fail "could not build the $name image of $release"
    fi
    refs+=("$name=$(push_image "openmapx-update-smoke/$name:$release" "$name" "$release")")
  done
  mkdir -p "$work/manifest-$release"
  sleep 1
  RELEASE="$release" REFS="${refs[*]}" SOURCE_REVISION="$(git rev-parse HEAD)" \
    SOURCE_SEQUENCE="$((release_sequence_base + release_counter))" \
    MIGRATION_HEAD="${MIGRATION_HEAD:-}" \
    CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" node -e '
    const fs = require("node:fs");
    const images = Object.fromEntries(process.env.REFS.split(" ").map((entry) => entry.split("=")));
    const builtAt = process.env.CREATED_AT;
    const revision = process.env.SOURCE_REVISION;
    const head = process.env.MIGRATION_HEAD
      ? JSON.parse(fs.readFileSync(process.env.MIGRATION_HEAD, "utf8"))
      : JSON.parse(fs.readFileSync("apps/api/src/db/migrations/meta/_journal.json", "utf8")).entries.at(-1);
    const manifest = {
      schemaVersion: 1,
      release: process.env.RELEASE,
      images,
      producer: { repository: "openmapx/openmapx", workflowPath: ".github/workflows/ci.yml",
        sourceRevision: revision, runId: 1, runAttempt: 1, event: "push" },
      buildMetadata: { version: 1, images: Object.fromEntries(Object.keys(images).map((name) =>
        [name, { sourceRevision: revision, inputHash: "0".repeat(64), builtAt, coldRefreshedAt: builtAt }])) },
      databaseMigrationHead: { tag: head.tag, when: head.when },
      stateEpoch: 1,
      sourceSequence: Number(process.env.SOURCE_SEQUENCE),
      createdAt: process.env.CREATED_AT,
    };
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  ' >"$work/manifest-$release/release-manifest.json"
  printf 'FROM scratch\nCOPY release-manifest.json /release-manifest.json\n' >"$work/manifest-$release/Dockerfile"
  docker build --quiet --tag "$registry/release-manifest:$release" "$work/manifest-$release" >/dev/null
  # The registry digest the manifest is pushed under, which the update must
  # name: the release the check resolved and the launcher runs again in.
  local pushed
  pushed="$(push_image "$registry/release-manifest:$release" release-manifest "$release")" ||
    fail "could not push the release manifest of $release"
  echo "${pushed#*@}" >"$work/manifest-oci-$release"
  docker tag "$registry/release-manifest:$release" "$registry/release-manifest:main"
  docker push --quiet "$registry/release-manifest:main" >/dev/null
  echo "$release" >"$work/current-release"
}

# The newest migration of release N, which this checkout built: its journal's
# `when`, as drizzle records it in created_at.
release_one_migration_head() {
  node -e '
    const journal = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    console.log(journal.entries.at(-1).when);
  ' "apps/api/src/db/migrations/meta/_journal.json"
}

# The newest applied migration's created_at, as the database records it.
database_migration_head() {
  postgis_query "SELECT max(created_at)::text FROM drizzle.__drizzle_migrations"
}

# The configuration generation the current pointer names.
current_generation() {
  readlink "$root/$infra/state/ops-agent/configuration/current" ||
    fail "the current configuration generation cannot be read"
}

# Publishes the next release with one more API migration:
#   make_release_with_migration <name> <sql>
# The API image derives from the previous release's, with <sql> as a new
# migration file and a journal entry for it newer than every other; the
# manifest names that entry as its databaseMigrationHead, and publish_release
# writes its sourceSequence and createdAt. EXTRA_api, when set, is added to the
# API image after the migration. Prints nothing; sets migration_head_when.
migration_head_when=""
make_release_with_migration() {
  local name="$1" sql="$2" base context tag container
  base="$registry/api:update-smoke-r$release_counter"
  context="$work/migration-$name"
  tag="9000_update_smoke_${name//-/_}"
  step "Add the migration $tag to the next release"
  rm -rf "$context"
  mkdir -p "$context"
  container="$(docker create "$base")" || fail "could not create a container of $base"
  if ! docker cp "$container:$api_migrations_dir/meta/_journal.json" "$context/base-journal.json" >/dev/null; then
    docker rm --force "$container" >/dev/null 2>&1 || true
    fail "could not read the migration journal of $base"
  fi
  docker rm --force "$container" >/dev/null 2>&1 || true
  printf '%s\n' "$sql" >"$context/$tag.sql"
  migration_head_when="$(TAG="$tag" node -e '
    const fs = require("node:fs");
    const [dir] = process.argv.slice(1);
    const journal = JSON.parse(fs.readFileSync(`${dir}/base-journal.json`, "utf8"));
    const last = journal.entries.at(-1);
    const when = Math.max(Date.now(), last.when + 1);
    journal.entries.push({ idx: journal.entries.length, version: last.version, when,
      tag: process.env.TAG, breakpoints: true });
    fs.writeFileSync(`${dir}/_journal.json`, `${JSON.stringify(journal, null, 2)}\n`);
    fs.writeFileSync(`${dir}/head.json`, JSON.stringify({ tag: process.env.TAG, when }));
    console.log(when);
  ' "$context")" || fail "could not write the migration journal"
  rm -f "$context/base-journal.json"
  chmod 644 "$context"/*
  CONTEXT_api="$context" MIGRATION_HEAD="$context/head.json" \
    EXTRA_api="COPY $tag.sql $api_migrations_dir/$tag.sql
COPY _journal.json $api_migrations_dir/meta/_journal.json
${EXTRA_api:-}" publish_release
}

# Publishes the next release with the built-in service manifests its agent and
# release helper carry changed:
#   publish_release_with_services '<JSON>'
# The JSON maps service ids to fields replaced in their manifest's container
# section; an "environment" object is merged into the container's environment.
publish_release_with_services() {
  local patches="$1" context="$work/services-r$((release_counter + 1))"
  rm -rf "$context"
  mkdir -p "$context"
  printf '%s\n' "$patches" >"$context/service-patches.json"
  cat >"$context/rewrite-services.cjs" <<'SCRIPT'
const fs = require("node:fs");
const path = require("node:path");
const [assets] = process.argv.slice(2);
const patches = JSON.parse(fs.readFileSync(path.join(__dirname, "service-patches.json"), "utf8"));
const patched = new Set();
for (const name of fs.readdirSync(assets)) {
  if (!name.endsWith("-service.json")) continue;
  const file = path.join(assets, name);
  const service = JSON.parse(fs.readFileSync(file, "utf8"));
  const patch = patches[service.id];
  if (!patch) continue;
  const { environment, ...fields } = patch;
  service.container = { ...service.container, ...fields };
  if (environment)
    service.container.environment = { ...service.container.environment, ...environment };
  fs.writeFileSync(file, `${JSON.stringify(service, null, 2)}\n`);
  patched.add(service.id);
}
const missing = Object.keys(patches).filter((id) => !patched.has(id));
if (missing.length > 0) throw Error(`no built-in manifest of ${missing.join(", ")}`);
SCRIPT
  chmod 644 "$context"/*
  CONTEXT_ops_agent="$context" EXTRA_ops_agent="COPY service-patches.json rewrite-services.cjs /tmp/update-smoke/
RUN node /tmp/update-smoke/rewrite-services.cjs $ops_agent_assets_dir" publish_release
}

image_id_of() {
  local container
  container="$(docker ps --quiet --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1" | head -1)"
  [[ -n "$container" ]] || return 0
  docker inspect --format '{{.Image}}' "$container"
}

expected_image_id() { docker image inspect --format '{{.Id}}' "$registry/$1:$2"; }

# Once compose release has pinned the CLI image, use its Compose for the
# initial containers too. A runner's Compose can write a different version
# on the labels, making even unchanged services unreadable to the drift check.
start_pinned_release() {
  local suffix="${1:-}"
  install_operator_launcher
  logged "render$suffix" launcher_cli compose render || fail "compose render failed"
  logged "start$suffix" launcher_cli services start postgis redis traefik api data-manager ||
    fail "services start failed"
  logged "up$suffix" launcher_cli compose up || fail "compose up failed"
  assert_stack_healthy
}

install_release_one() {
  reset_project
  configure_environment
  set_env OPENMAPX_RELEASE main
  set_env OPENMAPX_RELEASE_MANIFEST_REPOSITORY "$registry/release-manifest"
  disable_background_maintenance
  release_counter=0
  publish_release
  step "Install release N"
  logged release openmapx compose release || fail "compose release failed"
  start_pinned_release
  [[ "$(image_id_of api)" == "$(expected_image_id api update-smoke-r1)" ]] ||
    fail "the API does not run release N"
  create_admin_session
}

# Work that would hold services while a case updates, off before the first
# render. The first notable-places build starts right after the installation,
# runs for minutes and holds the data-manager target. A scheduled backup, at
# the instance's daily slot, leases services one at a time. The host apply
# leases every service and is refused while another operation holds one, and
# it does not wait for the API's maintenance slot, so neither may run
# meanwhile. Each case tests the update.
disable_background_maintenance() {
  set_env NOTABLE_PLACES_REFRESH_CRON off
  set_env BACKUPS_SCHEDULE_ENABLED false
}

# Checks the published release and prints "<release id> <manifest digest>".
# The restore rehearsal checks its installed release with it; the cases of
# this file check through `openmapx update check` (check_update).
check_release() {
  local output release digest
  output="$(openmapx compose release --check 2>&1)" || fail "compose release --check failed: $output"
  release="$(sed -nE 's/.*Checked release: ([A-Za-z0-9._-]+).*/\1/p' <<<"$output" | head -1)"
  digest="$(sed -nE 's/.*Manifest digest: (sha256:)?([a-f0-9]{64}).*/\2/p' <<<"$output" | head -1)"
  [[ -n "$release" && -n "$digest" ]] || fail "could not read the checked release from: $output"
  echo "$release $digest"
}

# The host's own records are owned by the owner of infra/docker/state, which
# the launcher runs the CLI as. A smoke run as another user reads them, and
# runs the launcher, through sudo.
state_runner=()
set_state_runner() {
  state_runner=()
  [[ "$(stat -c %u "$root/$infra/state")" == "$(id -u)" ]] || state_runner=(sudo -n)
}

# Prints a file under infra/docker/state, read as its owner:
#   state_cat <path below infra/docker/state>
state_cat() { ${state_runner[@]+"${state_runner[@]}"} cat "$root/$infra/state/$1"; }

# The ops-agent image the current configuration generation names for the CLI,
# as the launcher reads it.
current_cli_image() {
  local image
  image="$(state_cat ops-agent/configuration/current/cli-image)" ||
    fail "the current configuration generation names no CLI image"
  [[ "$image" =~ ^[^[:space:]@]+@sha256:[a-f0-9]{64}$ ]] ||
    fail "the current configuration generation names no release image for the CLI: $image"
  echo "$image"
}

# Writes the launcher an ops-agent image prints for itself, as an operator
# installs a release's launcher asset, and makes it executable:
#   print_launcher <ops-agent image by digest> <path>
print_launcher() {
  local image="$1" path="$2"
  docker run --rm --entrypoint /sbin/tini "$image" -- node /app/apps/ops-agent/dist/cli.mjs \
    launcher print --image "$image" >"$path" || fail "$image printed no launcher"
  grep -qxF "BOOTSTRAP_IMAGE='$image'" "$path" || fail "the launcher $image printed does not bootstrap it"
  chmod 755 "$path"
}

# The launcher of the installed release, as an operator installs it, and the
# command that runs it: as the owner of the instance's state, with
# OPENMAPX_ROOT_DIR naming the instance, from the instance directory. It runs
# the CLI of whichever release the current configuration generation names, so
# it serves every later release too.
operator_launcher=""
launcher_argv=()
install_operator_launcher() {
  step "Install the launcher of the installed release"
  set_state_runner
  operator_launcher="$work/openmapx"
  print_launcher "$(current_cli_image)" "$operator_launcher"
  launcher_argv=(${state_runner[@]+"${state_runner[@]}"} env OPENMAPX_ROOT_DIR="$root" "$operator_launcher")
}

# Runs `openmapx <arguments>` through the installed launcher, as an operator
# on the host does: no administrator session and no API.
launcher_cli() { (cd "$root" && timeout --kill-after=30 "$update_timeout_seconds" "${launcher_argv[@]}" "$@"); }

# Stops the API, so the update is checked and applied while it is down, as an
# operator does when the API fails. The update recreates it.
stop_api() {
  step "Stop the API"
  local container
  container="$(service_containers api | head -1)"
  [[ -n "$container" ]] || fail "no API container runs to stop"
  docker stop --time 30 "$container" >/dev/null || fail "could not stop the API"
  ! api_answers || fail "the API still answers after it was stopped"
}

# Checks the configured channel from the host, as an operator does before an
# update, and prints "<release id> <manifest digest>". The check must offer
# the apply command for exactly that release: a check that refuses the
# release, finds it running or finds an update open prints none, whatever its
# exit status.
check_update() {
  local output release digest offered
  output="$(launcher_cli update check 2>&1)" || fail "openmapx update check failed: $output"
  release="$(sed -nE 's/^.*Checked release: ([A-Za-z0-9._-]+).*$/\1/p' <<<"$output" | head -1)"
  digest="$(sed -nE 's/^.*Manifest digest: (sha256:)?([a-f0-9]{64}).*$/\2/p' <<<"$output" | head -1)"
  [[ -n "$release" && -n "$digest" ]] || fail "could not read the checked release from: $output"
  offered="$(sed -nE 's/^.*Apply it: openmapx update apply --release-id ([A-Za-z0-9._-]+) --digest (sha256:)?([a-f0-9]{64})$/\1 \3/p' \
    <<<"$output" | tail -1)"
  [[ "$offered" == "$release $digest" ]] ||
    fail "openmapx update check did not offer to apply $release: $output"
  echo "$release $digest"
}

# Applies the checked release from the host, as an operator does: the
# installed launcher runs `openmapx update apply` without an administrator
# session, a receipt or the API, and the CLI runs itself again in the
# candidate's release. The apply must end as <expected> says: "committed"
# (status 0), "contained", "rolled_back" or "partial" (status 1), or "killed"
# (status 137: its candidate's launcher container was killed before it ended).
# Anything else fails the case, a stall included.
#   update_apply <name> <release> <digest> <expected> [backup]
# Only with "backup" does the update take the pre-update backup. The CLI's
# output is kept in $work/update-<name>.log, and each launcher container of
# the apply in $work/launcher-<name>-<id>.log (launcher_attempt). The apply
# must have recorded an update, whose records are checked
# (assert_host_update_records).
update_apply() {
  local name="$1" release="$2" digest="$3" expected="$4" backup="${5:-}" code since update_id
  local options=(--no-backup) cli_image outer candidate
  case "$expected" in
    committed) code=0 ;;
    contained | rolled_back | partial) code=1 ;;
    killed) code=137 ;;
    *) fail "update_apply cannot expect an apply that ends '$expected'" ;;
  esac
  [[ "$backup" != backup ]] || options=()
  # The installed release's image, which the launcher runs, and the
  # candidate's, which the apply runs itself again in.
  cli_image="$(current_cli_image)" || fail "the current configuration generation names no CLI image"
  outer="$(docker image inspect --format '{{.Id}}' "$cli_image")" ||
    fail "the image $cli_image the launcher runs is not on the host"
  candidate="$(expected_image_id ops-agent "$release")" ||
    fail "the operations-agent image of $release is not on the host"
  since="$(date +%s)"
  launcher_attempt "update-$name" "$name" "$outer $candidate" \
    update apply --release-id "$release" --digest "$digest" ${options[@]+"${options[@]}"}
  ((launcher_status == code)) ||
    fail "openmapx update apply to $release exited $launcher_status, not $code, the status of an apply that ends $expected: $(tail -5 "$work/update-$name.log" | tr '\n' ' ')"
  update_id="$(sed -nE "s/^.*Applying $release as update ([0-9a-f-]{36})$/\1/p" "$work/update-$name.log" | tail -1)"
  [[ -n "$update_id" ]] || fail "the apply to $release recorded no update"
  assert_host_update_records "$name" "$update_id" "$release" "$digest" "$since" "$expected" "$backup"
}

# Runs `openmapx <arguments>` through the installed launcher, as an operator
# on the host does, with its output in $work/<log>.log, and follows each
# launcher container of this instance that runs `openmapx <arguments>` on one
# of the image IDs given into $work/launcher-<name>-<id>.log: the output of a
# container the CLI starts then survives it. Each such container is recorded
# in $work/launchers-<name> as launcher_containers prints it, and in
# $work/launcher-ledger, the only containers this run ever stops.
#   launcher_attempt <log> <name> <image ids> <arguments>...
# A launcher container of this instance that already runs is refused and left
# running: this run could not tell it from its own. A command still running
# after update_timeout_seconds has stalled: the containers it started are
# stopped and the case fails, as it does when one of them still runs a minute
# after the command returned. Sets launcher_status to the command's status.
launcher_status=0
launcher_follower=""
launcher_attempt() {
  local log="$1" name="$2" images="$3" running started status=0 left
  shift 3
  running="$(launcher_containers any)" || fail "could not list this instance's launcher containers before openmapx $*"
  [[ -z "$running" ]] ||
    fail "launcher containers of this instance already run, so openmapx $* could not be told from them; they were left running: $(cut -d' ' -f1 <<<"$running" | tr '\n' ' ')"
  : >"$work/launchers-$name"
  started="$(date +%s)"
  follow_launchers "$name" "$images" "$started" "$@" &
  launcher_follower=$!
  (cd "$root" && logged "$log" timeout --kill-after=60 "$update_timeout_seconds" \
    "${launcher_argv[@]}" "$@") || status=$?
  launcher_status=$status
  # timeout ends a stalled command with 124, or 137 once it had to kill it; a
  # command killed before its deadline returns 137 as well.
  if ((status == 124 || status == 137)) && (($(date +%s) - started >= update_timeout_seconds)); then
    echo "✗ openmapx $* did not finish within ${update_timeout_seconds}s" >&2
    stop_followed_launchers "$name"
    stop_follower
    fail "openmapx $* did not finish within ${update_timeout_seconds}s; the launcher containers it started were stopped"
  fi
  if ! left="$(await_launchers_gone "$images" "$@")"; then
    stop_followed_launchers "$name"
    stop_follower
    fail "launcher containers of openmapx $* still ran a minute after it returned and were stopped: $(tr '\n' ' ' <<<"$left")"
  fi
  stop_follower
}

# The running launcher containers of this instance that run `openmapx
# <words>` (any command without words): the CLI of an ops-agent image the
# launcher started, with the launcher's interface variable, outside any
# Compose project, with this instance as its working directory and in
# OPENMAPX_ROOT_DIR, as the launcher resolves it. <images> is "any" or the
# image IDs, separated by spaces, one of which a container must run. Prints
# "<id> <image id> <release> <started>" for each: the release the launcher
# named in OPENMAPX_LAUNCHER_RELEASE ("-" for none) and when it started, in
# seconds since the epoch. Another instance's launcher containers on the same
# daemon are never listed.
#   launcher_containers <images|any> [words...]
launcher_containers() {
  local images="$1" ids instance
  shift
  instance="$(cd "$root" && pwd -P)" || return 1
  ids="$(docker ps --quiet --no-trunc 2>/dev/null)" || return 1
  [[ -n "$ids" ]] || return 0
  # An incomplete inventory cannot establish that the launcher has exited.
  # shellcheck disable=SC2086
  docker inspect $ids 2>/dev/null | LISTED="$ids" INSTANCE="$instance" IMAGES="$images" node -e '
    const { INSTANCE: instance, IMAGES: images } = process.env;
    const words = process.argv.slice(1);
    const cli = ["--", "node", "/app/apps/ops-agent/dist/cli.mjs"];
    const containers = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const listed = new Set(process.env.LISTED.split(/\s+/));
    if (!Array.isArray(containers) || containers.length !== listed.size ||
        !containers.every(c => listed.delete(c?.Id) && typeof c?.State?.Running === "boolean"))
      throw Error("Incomplete launcher inventory");
    for (const container of containers) {
      const config = container?.Config ?? {};
      const env = new Map((config.Env ?? []).map((entry) => {
        const at = entry.indexOf("=");
        return [entry.slice(0, at), entry.slice(at + 1)];
      }));
      const cmd = config.Cmd ?? [];
      const started = Math.floor(Date.parse(container.State?.StartedAt ?? "") / 1000);
      if (
        !/^[a-f0-9]{64}$/.test(container.Id ?? "") ||
        container.State?.Running !== true ||
        env.get("OPENMAPX_LAUNCHER_VERSION") !== "1" ||
        (config.Labels ?? {})["com.docker.compose.project"] ||
        config.WorkingDir !== instance ||
        env.get("OPENMAPX_ROOT_DIR") !== instance ||
        JSON.stringify(config.Entrypoint) !== JSON.stringify(["/sbin/tini"]) ||
        !cli.every((part, index) => cmd[index] === part) ||
        !words.every((word, index) => cmd[cli.length + index] === word) ||
        (images !== "any" && !images.split(" ").includes(container.Image)) ||
        !Number.isFinite(started)
      )
        continue;
      const release = env.get("OPENMAPX_LAUNCHER_RELEASE") || "-";
      console.log([container.Id, container.Image, release, started].join(" "));
    }
  ' "$@"
}

# Follows each launcher container of this instance that runs `openmapx
# <words>` on one of the images into its own log as it appears, and records it
# in $work/launchers-<name> and $work/launcher-ledger (see launcher_attempt).
# It stops by itself once the smoke has ended.
#   follow_launchers <name> <image ids> <since> <words>...
follow_launchers() {
  local name="$1" images="$2" since="$3" seen=" " id line
  shift 3
  while kill -0 "$$" 2>/dev/null; do
    while IFS= read -r line; do
      [[ -n "$line" ]] || continue
      ((${line##* } >= since)) || continue
      id="${line%% *}"
      [[ "$seen" == *" $id "* ]] && continue
      seen+="$id "
      echo "$line" >>"$work/launchers-$name"
      echo "$id" >>"$work/launcher-ledger"
      docker logs --follow "$id" >"$work/launcher-$name-${id:0:12}.log" 2>&1 &
    done < <(launcher_containers "$images" "$@")
    sleep 1
  done
}

# Stops the follower launcher_attempt started, if it runs.
stop_follower() {
  [[ -n "$launcher_follower" ]] || return 0
  kill "$launcher_follower" 2>/dev/null || true
  wait "$launcher_follower" 2>/dev/null || true
  launcher_follower=""
}

# Stops those of the given containers that still run as launcher containers
# of this instance: each gets SIGTERM, which an apply takes as an
# interruption, then SIGKILL. Any other container is left alone.
#   stop_launchers <id>...
stop_launchers() {
  local running id targets=()
  (($# > 0)) || return 0
  running=" $(launcher_containers any | cut -d' ' -f1 | tr '\n' ' ') " || {
    echo "Could not verify launcher ownership. No containers were stopped." >&2
    return 0
  }
  for id in "$@"; do
    [[ "$running" == *" $id "* ]] && targets+=("$id")
  done
  ((${#targets[@]} > 0)) || return 0
  echo "Stopping launcher containers: ${targets[*]}" >&2
  docker stop --time 120 "${targets[@]}" >/dev/null 2>&1 || true
}

# Stops the launcher containers launcher_attempt followed as <name> that still run.
stop_followed_launchers() {
  [[ -s "$work/launchers-$1" ]] || return 0
  # shellcheck disable=SC2046 # One container id per word.
  stop_launchers $(cut -d' ' -f1 "$work/launchers-$1")
}

# Stops every launcher container this run followed that still runs as a
# launcher container of this instance, as the smoke exits.
stop_own_launchers() {
  [[ -n "${work:-}" && -s "$work/launcher-ledger" ]] || return 0
  # shellcheck disable=SC2046 # One container id per word.
  stop_launchers $(sort -u "$work/launcher-ledger")
}

# Waits until no launcher container of this instance runs `openmapx <words>`
# on one of the images; they remove themselves when the CLI ends. Prints
# those still running a minute later, which run on without the command, and
# returns 1.
#   await_launchers_gone <image ids> <words>...
await_launchers_gone() {
  local deadline=$((SECONDS + 60)) left
  while true; do
    if left="$(launcher_containers "$@" | cut -d' ' -f1)"; then
      [[ -n "$left" ]] || return 0
    else
      left="launcher inventory unavailable"
    fi
    if ((SECONDS >= deadline)); then
      echo "$left"
      return 1
    fi
    sleep 2
  done
}

# Bound a database restore to the same launcher and instance as the apply.
revert_after_migration() {
  local release="$1" cli_image outer candidate
  cli_image="$(current_cli_image)" || fail "the current generation names no CLI image"
  outer="$(docker image inspect --format '{{.Id}}' "$cli_image")" ||
    fail "the launcher image $cli_image is unavailable"
  candidate="$(expected_image_id ops-agent "$release")" ||
    fail "the operations-agent image of $release is unavailable"
  launcher_attempt revert-after-migration revert-after-migration "$outer $candidate" update revert --yes
  ((launcher_status == 0)) || fail "openmapx update revert exited $launcher_status"
}

# The registry digest publish_release pushed a release's manifest under.
release_oci_digest() { cat "$work/manifest-oci-$1"; }

# Checks the records of an update applied from the host: the update names the
# checked release by its manifest digest and by the registry digest its
# manifest was pushed under, and the candidate's operations-agent image as its
# helper; it has no API job and no maintenance; its first attempt was launched
# by the host CLI in the candidate's launcher container this apply started and
# followed (the candidate's image, naming the checked release, started since
# <since>); the CLI ran itself again in the candidate's release; and the
# operations agent launched no release helper since the apply started. An
# apply that ended <expected> printed that end once with its terminal message,
# and the control audit holds its start and that end, once each. A killed
# apply printed no end and the audit holds only its start.
#   assert_host_update_records <name> <update id> <release> <digest> <since> <expected> [backup]
assert_host_update_records() {
  local name="$1" id="$2" release="$3" digest="$4" since="$5" expected="$6" backup="${7:-}" log
  local update attempt audit helpers
  log="$work/update-$name.log"
  grep -qF "Running the update in release $release." "$log" ||
    fail "the apply did not run itself again in the release $release"
  update="$(state_cat "ops-agent/release-updates/$id/update.json")" ||
    fail "the update $id has no readable update record"
  attempt="$(state_cat "ops-agent/release-updates/$id/attempt-1.json")" ||
    fail "the update $id has no readable first attempt"
  audit="$(state_cat ops-agent/control-audit.jsonl)" || fail "the control audit cannot be read"
  UPDATE="$update" ATTEMPT="$attempt" AUDIT="$audit" ID="$id" RELEASE="$release" DIGEST="$digest" \
    OCI="$(release_oci_digest "$release")" HELPER="$(expected_image_id ops-agent "$release")" \
    BACKUP="$backup" EXPECTED="$expected" SINCE="$since" LOG="$log" \
    OBSERVED="$work/launchers-$name" node -e '
    const fs = require("node:fs");
    const env = process.env;
    const hex = (value) => (typeof value === "string" ? value.replace(/^sha256:/, "") : value);
    const update = JSON.parse(env.UPDATE);
    const attempt = JSON.parse(env.ATTEMPT);
    const problems = [];
    if (update.updateId !== env.ID) problems.push(`the record names the update ${update.updateId}`);
    if (update.to?.releaseId !== env.RELEASE) problems.push(`it applies ${update.to?.releaseId}`);
    if (hex(update.to?.manifestDigest) !== hex(env.DIGEST))
      problems.push(`its manifest digest is ${update.to?.manifestDigest}, not the checked ${env.DIGEST}`);
    if (!hex(env.OCI) || hex(update.to?.ociDigest) !== hex(env.OCI))
      problems.push(`its registry digest is ${update.to?.ociDigest}, not the pushed ${env.OCI}`);
    if (update.to?.helperImageId !== env.HELPER)
      problems.push(`its helper image is ${update.to?.helperImageId}, not the candidate ops-agent ${env.HELPER}`);
    if (update.apiJobId !== null) problems.push(`it names the API job ${update.apiJobId}`);
    if (update.maintenanceId !== null) problems.push(`it names the maintenance ${update.maintenanceId}`);
    if ((update.backupId !== null) !== (env.BACKUP === "backup"))
      problems.push(`its pre-update backup is ${update.backupId}`);
    if (attempt.updateId !== env.ID || attempt.mode !== "apply" || attempt.launchedBy !== "host-cli")
      problems.push(`its first attempt is ${attempt.mode} launched by ${attempt.launchedBy}`);
    // The launcher container the first attempt names is the candidate one
    // this apply started and followed.
    const observed = fs.readFileSync(env.OBSERVED, "utf8").split("\n").filter(Boolean).map((line) => {
      const [id, image, release, started] = line.split(" ");
      return { id, image, release, started: Number(started) };
    });
    const launcher = observed.find((entry) => entry.id === attempt.launcherContainerId);
    if (!launcher || launcher.image !== env.HELPER || launcher.release !== `sha256:${hex(env.DIGEST)}` ||
        !(launcher.started >= Number(env.SINCE)))
      problems.push(`its first attempt names the launcher container ${attempt.launcherContainerId}, not the candidate one this apply started: ${JSON.stringify(launcher ?? null)}`);
    const entries = env.AUDIT.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const starts = entries.filter((entry) => entry.action === "update.apply" && entry.updateId === env.ID);
    const started = starts[0];
    if (starts.length !== 1 || started.to !== env.RELEASE || hex(started.manifestDigest) !== hex(env.DIGEST) ||
        started.from !== update.from?.releaseId || started.backupId !== update.backupId)
      problems.push(`the control audit does not hold its start once: ${JSON.stringify(starts)}`);
    const ends = entries.filter((entry) => entry.action === "update.apply.ended" && entry.updateId === env.ID);
    const lines = fs.readFileSync(env.LOG, "utf8").split(/\r?\n/);
    const reported = lines.filter((line) => line.includes(`The update ${env.ID} to ${env.RELEASE} ended `));
    if (env.EXPECTED === "killed") {
      if (reported.length > 0) problems.push(`the killed apply reported an end: ${reported.join(" | ")}`);
      if (ends.length > 0) problems.push(`the control audit holds an end of the killed apply: ${JSON.stringify(ends)}`);
    } else {
      if (reported.length !== 1 || !reported[0].endsWith(` ended ${env.EXPECTED}.`))
        problems.push(`its CLI did not report the end ${env.EXPECTED} once: ${reported.join(" | ") || "no end"}`);
      const terminal = {
        committed: "Verify the running container image digests and service health before declaring the update complete.",
        contained: `${update.from?.releaseId} still runs. Fix the reported cause, then run openmapx update check again.`,
        rolled_back: `${update.from?.releaseId} still runs. Fix the reported cause, then run openmapx update check again.`,
        partial: "The update is still open: run openmapx update status, then openmapx update finish or openmapx update revert.",
      }[env.EXPECTED];
      if (!terminal || !lines.some((line) => line.includes(terminal)))
        problems.push(`its CLI did not end with: ${terminal}`);
      if (ends.length !== 1 || ends[0].outcome !== env.EXPECTED)
        problems.push(`the control audit does not hold its end ${env.EXPECTED} once: ${JSON.stringify(ends)}`);
    }
    if (problems.length > 0) {
      console.error(problems.join("\n"));
      process.exit(1);
    }
  ' || fail "the records of the update $id to $release are not those of a host apply"
  helpers="$(docker events --since "$since" --until "$(date +%s)" --filter type=container \
    --filter event=start --format '{{.Actor.Attributes.name}}')" ||
    fail "could not read the container start events of the update $id"
  helpers="$(grep '^openmapx-release-helper-' <<<"$helpers" || true)"
  [[ -z "$helpers" ]] ||
    fail "the operations agent launched a release helper during the host apply: $(tr '\n' ' ' <<<"$helpers")"
}

# Order in which the update recreated services, from Compose's events.
recreate_order() {
  docker events --since "$1" --until "$(date +%s)" --filter "type=container" --filter "event=start" \
    --filter "label=com.docker.compose.project=$project" \
    --format '{{index .Actor.Attributes "com.docker.compose.service"}}'
}

agent_journal_dir="$root/$infra/state/ops-agent"

# Runs a Node script on the agent's journal directory, mounted at /journal, as
# the journal's owner, on the image of the agent that runs now, or of the agent
# container given as the second argument when it is stopped.
with_agent_journal() {
  local agent="${2:-}" image owner
  [[ -n "$agent" ]] || agent="$(agent_container)"
  [[ -n "$agent" ]] || fail "no operations agent runs"
  image="$(docker inspect --format '{{.Image}}' "$agent")"
  [[ -f "$agent_journal_dir/jobs.json" ]] || fail "the agent journal does not exist"
  owner="$(stat -c %u:%g "$agent_journal_dir/jobs.json")"
  docker run --rm --network none --user "$owner" --volume "$agent_journal_dir:/journal" \
    --entrypoint node "$image" -e "$1"
}

# Adds two rows another release could have written: their identity is valid,
# their operation is a shape the running release refuses. One finished, and one
# was running when its agent stopped. The agent is stopped while they are
# added and started again, so it starts on them.
add_foreign_journal_rows() {
  step "Add journal rows another release wrote"
  local agent
  agent="$(agent_container)"
  [[ -n "$agent" ]] || fail "no operations agent runs"
  docker stop --time 30 "$agent" >/dev/null || fail "could not stop the operations agent"
  with_agent_journal '
    const fs = require("node:fs");
    const path = "/journal/jobs.json";
    const file = JSON.parse(fs.readFileSync(path, "utf8"));
    if (file.version !== 1) throw Error(`unexpected journal version ${file.version}`);
    const at = new Date(Date.now() - 60_000).toISOString();
    const row = (label, state, extra) => ({
      executionVersion: 1,
      requestVersion: 1,
      admittedAt: Date.parse(at),
      deadlineAt: Date.parse(at) + 3_600_000,
      operationFingerprint: "e".repeat(64),
      deploymentBudgetMs: 3_600_000,
      role: "api",
      operation: { kind: "service.pull", serviceId: "redis", pullPolicy: "always" },
      operationId: `job1_updateSmokeForeign${label}`,
      operationKey: `opk1_updateSmokeForeign${label}`,
      fingerprint: "f".repeat(64),
      resourceId: "redis",
      state,
      submittedAt: at,
      updatedAt: at,
      ...extra,
    });
    // The finished row is a configuration apply whose result no release reads;
    // its settlement is in the form every release reads.
    file.jobs.push(
      row("Done", "succeeded", {
        operation: { kind: "configurationMaintenance.apply", maintenanceId: "m", pullPolicy: "always" },
        resourceId: "m",
        result: { changed: true },
        settlement: {
          outcome: "not_committed",
          summary: { reason: "failed", cleanupFailed: false },
        },
        terminalAt: at,
      }),
      row("Open", "running", {}),
    );
    fs.writeFileSync(`${path}.update-smoke`, JSON.stringify(file), { mode: 0o600 });
    fs.renameSync(`${path}.update-smoke`, path);
  ' "$agent" || fail "could not add the foreign journal rows"
  docker start "$agent" >/dev/null || fail "could not start the operations agent again"
  assert_stack_healthy
  assert_foreign_journal_rows "release N"
}

# The rows add_foreign_journal_rows added are still in the journal: the
# finished one as written, the other failed as needing recovery. The running
# agent reported both at its start.
assert_foreign_journal_rows() {
  local when="$1" agent
  with_agent_journal '
    const file = JSON.parse(require("node:fs").readFileSync("/journal/jobs.json", "utf8"));
    const find = (label) => file.jobs.find((job) => job.operationId === `job1_updateSmokeForeign${label}`);
    const done = find("Done"), open = find("Open");
    if (!done || done.state !== "succeeded" || done.operation.pullPolicy !== "always" ||
        done.settlement?.outcome !== "not_committed")
      throw Error(`the finished foreign row is not kept as written: ${JSON.stringify(done)}`);
    if (!open || open.state !== "failed" || open.errorClass !== "recovery_required" || open.interrupted !== true)
      throw Error(`the unfinished foreign row did not fail as needing recovery: ${JSON.stringify(open)}`);
  ' || fail "the journal lost the foreign rows after $when"
  agent="$(agent_container)"
  # grep reads the whole log: an early exit (-q) would end docker logs with
  # SIGPIPE, which pipefail turns into a failure once the log is long.
  docker logs "$agent" 2>&1 | grep -F "Kept 2 job journal row(s) that another release recorded" >/dev/null ||
    fail "the operations agent of $when did not report the foreign journal rows"
}

case_happy() {
  step "Case: self-update to N+1"
  install_release_one
  add_foreign_journal_rows
  publish_release
  stop_api
  read -r release digest < <(check_update)
  local since
  since="$(date +%s)"
  update_apply happy "$release" "$digest" committed
  assert_stack_healthy
  assert_release_images "$release"
  [[ "$(recreate_order "$since" | tail -1)" == ops-agent ]] ||
    fail "the operations agent was not recreated last: $(recreate_order "$since" | tr '\n' ' ')"
  assert_foreign_journal_rows "the update to $release"
}

case_unhealthy() {
  step "Case: the new API image is unhealthy"
  install_release_one
  # The service's own healthcheck (HTTP on the API's port) overrides any image
  # HEALTHCHECK, so N+1's API starts a process that never answers it.
  EXTRA_api=$'ENTRYPOINT ["node", "-e", "setInterval(() => {}, 1e9)"]\nCMD []' publish_release
  stop_api
  read -r release digest < <(check_update)
  local agent_before
  agent_before="$(image_id_of ops-agent)"
  # Ten minutes cover the helper's wait for the API's health. The rollback
  # recreates the replaced services from the original generation, API N among
  # them, although it was stopped before the update.
  update_timeout_seconds=600 update_apply unhealthy "$release" "$digest" rolled_back
  # The agent is the only release service recreated after the API.
  [[ "$(image_id_of ops-agent)" == "$agent_before" ]] || fail "the agent was replaced"
  assert_last_update_outcome rolled_back
  assert_release_images update-smoke-r1

  # Agent N starts again on the state the attempt left, as it would after a
  # host restart, and the host CLI finds nothing held: no lease, no open
  # update, no lock and no agent operation without an outcome.
  step "Start agent N again and read the control status"
  docker restart --time 30 "$(agent_container)" >/dev/null || fail "could not restart the operations agent"
  assert_stack_healthy
  local deadline=$((SECONDS + 120)) control
  until control="$(launcher_cli control status 2>&1)" &&
    grep -qF "No leases are held." <<<"$control" &&
    ! grep -qE "is open: run openmapx update status|records cannot be read|^Lock |without a final outcome" <<<"$control"; do
    ((SECONDS < deadline)) || fail "openmapx control status is not settled after the rolled_back update: $control"
    sleep 5
  done
}

# Every release-pinned service in the default selection runs the release's image.
assert_release_images() {
  local release="$1" name
  for name in api data-manager ops-agent web; do
    [[ "$(image_id_of "$name")" == "$(expected_image_id "$name" "$release")" ]] ||
      fail "$name does not run $release"
  done
}

# The newest update is closed and ended with the outcome, as the host CLI
# reports it through the launcher without the API.
assert_last_update_outcome() {
  local outcome="$1" output
  output="$(launcher_cli update status 2>&1)" || fail "openmapx update status failed: $output"
  if ! grep -qF "No update is open." <<<"$output" || ! grep -qF ", ended $outcome." <<<"$output"; then
    fail "the update did not end $outcome: $output"
  fi
}

# The newest update is still open with the outcome, as the host CLI reports it
# through the launcher without the API, and no release helper of it runs.
assert_open_update_outcome() {
  local outcome="$1" output
  output="$(launcher_cli update status 2>&1)" || fail "openmapx update status failed: $output"
  if grep -qF "No update is open." <<<"$output" || ! grep -qF "Outcome: $outcome" <<<"$output" ||
    grep -qF "A release helper of this update runs." <<<"$output"; then
    fail "the update is not open with the outcome $outcome: $output"
  fi
}

# The attention list holds an item with the key, read with the administrator
# signed in again: a reverted database is a restored one, without sessions.
assert_attention() {
  sign_in_admin
  attention_has "$1" || fail "the attention item $1 is missing"
}

# The API answers its status route through Traefik.
api_answers() {
  curl --silent --insecure --fail --max-time 10 https://localhost/api/status >/dev/null
}

# Where the update's first attempt stands, from its progress and attempt
# records: "soaking <launcher container id>" while the candidate soaks the
# replaced services with no outcome, "ended <outcome>" once it has one,
# "invalid <reason>" when the first attempt is not a host apply's, and
# "waiting <phase>" otherwise, also while the records cannot be read yet.
#   apply_soak_state <update id>
apply_soak_state() {
  local id="$1" progress attempt
  if ! progress="$(state_cat "ops-agent/release-updates/$id/progress.json" 2>/dev/null)" ||
    ! attempt="$(state_cat "ops-agent/release-updates/$id/attempt-1.json" 2>/dev/null)"; then
    echo "waiting for its records"
    return 0
  fi
  PROGRESS="$progress" ATTEMPT="$attempt" ID="$id" node -e '
    const { PROGRESS, ATTEMPT, ID } = process.env;
    let progress, attempt;
    try {
      progress = JSON.parse(PROGRESS);
      attempt = JSON.parse(ATTEMPT);
    } catch {
      console.log("waiting for readable records");
      process.exit(0);
    }
    if (attempt.updateId !== ID || attempt.mode !== "apply" || attempt.launchedBy !== "host-cli" ||
        !/^[a-f0-9]{64}$/.test(attempt.launcherContainerId ?? ""))
      console.log(`invalid ${JSON.stringify(attempt)} is not the first attempt of a host apply`);
    else if (progress.updateId !== ID || progress.attemptId !== attempt.attemptId)
      console.log("waiting for the progress of its first attempt");
    else if (progress.outcome !== null) console.log(`ended ${progress.outcome}`);
    else if (progress.phase === "soaking") console.log(`soaking ${attempt.launcherContainerId}`);
    else console.log(`waiting ${progress.phase}`);
  '
}

# Kills the apply of <release> that runs in the background as <pid> while its
# candidate soaks the replaced services, as a host that loses the process
# mid-update would. Waits for the update the apply logged and for its soak,
# no longer than update_timeout_seconds, and fails when the apply ends
# first. Only the launcher container the update's first attempt names is
# killed, and only once it is proven to be this run's: a running launcher
# container of this instance, on the candidate's operations-agent image and
# naming the checked release, running `openmapx update apply` of that release,
# started since <since> and followed by this apply. It removes itself. Sets
# killed_update_id.
#   kill_apply_while_soaking <name> <release> <digest> <since> <pid>
killed_update_id=""
kill_apply_while_soaking() {
  local name="$1" release="$2" digest="$3" since="$4" apply="$5" log="$work/update-$1.log"
  local deadline=$((SECONDS + update_timeout_seconds)) id="" state="waiting for the update" status
  local candidate container line image named started
  step "Kill the apply of $release while it soaks"
  candidate="$(expected_image_id ops-agent "$release")" ||
    fail "the operations-agent image of $release is not on the host"
  while true; do
    [[ -n "$id" ]] ||
      id="$(sed -nE "s/^.*Applying $release as update ([0-9a-f-]{36})$/\1/p" "$log" 2>/dev/null | tail -1)"
    [[ -z "$id" ]] || state="$(apply_soak_state "$id")"
    case "$state" in
      soaking\ *) break ;;
      ended\ *) fail "the update $id to $release ${state} before it could be killed" ;;
      invalid\ *) fail "the update $id to $release: ${state#invalid }" ;;
    esac
    if ! kill -0 "$apply" 2>/dev/null; then
      status=0
      wait "$apply" || status=$?
      fail "the apply of $release ended with status $status before its soak (${state})"
    fi
    ((SECONDS < deadline)) ||
      fail "the apply of $release did not reach its soak within ${update_timeout_seconds}s (${state})"
    sleep 2
  done
  container="${state#soaking }"
  line="$(launcher_containers "$candidate" update apply --release-id "$release" --digest "$digest" |
    awk -v id="$container" '$1 == id')"
  [[ -n "$line" ]] ||
    fail "the first attempt of $id names $container, which is no running launcher container of this instance running the apply of $release on its candidate's image"
  read -r _ image named started <<<"$line"
  [[ "$named" == "sha256:$digest" ]] ||
    fail "launcher container $container runs release $named, not the checked sha256:$digest"
  ((started >= since)) || fail "launcher container $container started before this apply"
  grep -q "^$container $image " "$work/launchers-$name" ||
    fail "launcher container $container was not followed by this apply"
  # Still in its soak right before the kill: an apply that ended meanwhile is
  # left as it is.
  state="$(apply_soak_state "$id")"
  [[ "$state" == "soaking $container" ]] ||
    fail "the update $id to $release left its soak before it could be killed: $state"
  echo "Killing launcher container $container of the update $id" >&2
  docker kill --signal KILL "$container" >/dev/null || fail "could not kill launcher container $container"
  deadline=$((SECONDS + 60))
  while docker container inspect "$container" >/dev/null 2>&1; do
    ((SECONDS < deadline)) || fail "the killed launcher container $container is still there"
    sleep 1
  done
  killed_update_id="$id"
}

# The update the killed apply recorded is still open without an outcome, in
# its soak, and its first attempt's host lease is held. Sets
# killed_operation_key to the operation the lease belongs to.
#   assert_killed_apply_held <update id>
killed_operation_key=""
assert_killed_apply_held() {
  local id="$1" status attempt leases
  step "Check that the killed update $id is open and holds its lease"
  status="$(launcher_cli update status 2>&1)" || fail "openmapx update status failed: $status"
  if ! grep -qF "Update $id: " <<<"$status" ||
    ! grep -qF "Outcome: none recorded, phase soaking" <<<"$status"; then
    fail "the killed update $id is not open in its soak without an outcome: $status"
  fi
  attempt="$(state_cat "ops-agent/release-updates/$id/attempt-1.json")" ||
    fail "the update $id has no readable first attempt"
  leases="$(state_cat leases/leases.json)" || fail "the lease store cannot be read"
  killed_operation_key="$(ATTEMPT="$attempt" LEASES="$leases" node -e '
    const attempt = JSON.parse(process.env.ATTEMPT);
    const { leases } = JSON.parse(process.env.LEASES);
    const lease = leases.find((entry) => entry.leaseId === attempt.leaseId);
    if (!lease || lease.state !== "held" || lease.ownerKind !== "release.apply" ||
        lease.owner?.executor !== "host-cli" || !lease.owner?.operationKey) {
      console.error(`lease ${attempt.leaseId}: ${JSON.stringify(lease ?? null)}`);
      process.exit(1);
    }
    console.log(lease.owner.operationKey);
  ')" || fail "the host lease of the killed apply of $id is not held"
}

# Finishes the killed update through the installed launcher, which now runs
# the candidate's CLI, and checks what the finish did: it took over the
# killed attempt's lease, recorded a second attempt of its own, launched by
# the host CLI in the launcher container it ran in, committed the update and
# left no lease of either attempt. The control audit still holds the apply's
# start and no end of it.
#   finish_killed_apply <name> <release> <update id>
finish_killed_apply() {
  local name="$1" release="$2" id="$3" log="$work/finish-$1.log" cli_image outer candidate
  local first second leases audit
  step "Finish the killed update $id from the host"
  cli_image="$(current_cli_image)" || fail "the current configuration generation names no CLI image"
  outer="$(docker image inspect --format '{{.Id}}' "$cli_image")" ||
    fail "the image $cli_image the launcher runs is not on the host"
  candidate="$(expected_image_id ops-agent "$release")" ||
    fail "the operations-agent image of $release is not on the host"
  first="$(state_cat "ops-agent/release-updates/$id/attempt-1.json")" ||
    fail "the update $id has no readable first attempt"
  launcher_attempt "finish-$name" "finish-$name" "$outer $candidate" update finish
  ((launcher_status == 0)) ||
    fail "openmapx update finish of the killed update $id exited $launcher_status: $(tail -5 "$log" | tr '\n' ' ')"
  grep -qF "Took over the lease of the interrupted attempt $killed_operation_key" "$log" ||
    fail "the finish did not take over the lease of the killed attempt $killed_operation_key"
  grep -qF "The finish of update $id ended committed." "$log" ||
    fail "the finish did not commit the update $id: $(tail -5 "$log" | tr '\n' ' ')"
  second="$(state_cat "ops-agent/release-updates/$id/attempt-2.json")" ||
    fail "the finish of $id recorded no second attempt"
  ! state_cat "ops-agent/release-updates/$id/attempt-3.json" >/dev/null 2>&1 ||
    fail "the finish of $id recorded more than one attempt"
  leases="$(state_cat leases/leases.json)" || fail "the lease store cannot be read"
  audit="$(state_cat ops-agent/control-audit.jsonl)" || fail "the control audit cannot be read"
  FIRST="$first" SECOND="$second" LEASES="$leases" AUDIT="$audit" ID="$id" HELPER="$candidate" \
    OBSERVED="$work/launchers-finish-$name" node -e '
    const env = process.env;
    const first = JSON.parse(env.FIRST);
    const second = JSON.parse(env.SECOND);
    const problems = [];
    if (second.updateId !== env.ID || second.mode !== "finish" || second.launchedBy !== "host-cli")
      problems.push(`its second attempt is ${second.mode} of ${second.updateId} launched by ${second.launchedBy}`);
    const observed = require("node:fs").readFileSync(env.OBSERVED, "utf8").split("\n").filter(Boolean)
      .map((line) => line.split(" "));
    if (second.launcherContainerId === first.launcherContainerId ||
        !observed.some(([id, image]) => id === second.launcherContainerId && image === env.HELPER))
      problems.push(`its second attempt names the launcher container ${second.launcherContainerId}, not the candidate one the finish ran in`);
    if (second.leaseId === first.leaseId || second.attemptId === first.attemptId)
      problems.push("its second attempt reuses the lease or the identity of the killed attempt");
    const { leases } = JSON.parse(env.LEASES);
    const left = leases.filter((lease) => [first.leaseId, second.leaseId].includes(lease.leaseId) ||
      lease.owner?.executor === "host-cli");
    if (left.length > 0) problems.push(`host leases are left: ${JSON.stringify(left)}`);
    const entries = env.AUDIT.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const of = (action) => entries.filter((entry) => entry.action === action && entry.updateId === env.ID);
    if (of("update.apply").length !== 1 || of("update.apply.ended").length !== 0)
      problems.push(`the control audit does not hold the start alone of the killed apply: ${JSON.stringify(entries)}`);
    if (problems.length > 0) {
      console.error(problems.join("\n"));
      process.exit(1);
    }
  ' || fail "the finish of the killed update $id is not that of a host finish taking over a killed apply"
}

# Applies a release whose API image carries one more migration, applied by the
# release helper before it replaces any service, with the API stopped. The
# apply is killed while the candidate soaks the replaced services, and
# `openmapx update finish` through the launcher takes over the killed
# attempt's lease and commits the update.
case_migration() {
  step "Case: the next release migrates the database, and its apply is killed in its soak"
  install_release_one
  make_release_with_migration migration \
    'CREATE TABLE "update_smoke_migration" ("id" integer PRIMARY KEY);'
  stop_api
  read -r release digest < <(check_update)
  local since apply
  since="$(date +%s)"
  # The observer reads the log before the launcher has finished its preflight.
  : >"$work/update-migration.log"
  update_apply migration "$release" "$digest" killed &
  apply=$!
  kill_apply_while_soaking migration "$release" "$digest" "$since" "$apply"
  wait "$apply" || fail "the killed apply of $release did not leave the records of a killed host apply"
  assert_killed_apply_held "$killed_update_id"
  finish_killed_apply migration "$release" "$killed_update_id"
  assert_stack_healthy
  assert_release_images "$release"
  assert_last_update_outcome committed
  [[ "$(database_migration_head)" == "$migration_head_when" ]] ||
    fail "the database is not at $release's migration head"
  [[ "$(postgis_query "SELECT to_regclass('public.update_smoke_migration') IS NOT NULL")" == t ]] ||
    fail "the migration of $release did not create its table"
}

# The extra migration raises: the helper stops it, the transaction rolls back,
# API N starts again and nothing else was replaced.
case_failing_migration() {
  step "Case: the next release's migration fails"
  install_release_one
  local generation_before
  generation_before="$(current_generation)"
  make_release_with_migration failing-migration \
    "DO \$\$ BEGIN RAISE EXCEPTION 'update smoke: this migration fails'; END \$\$;"
  # The API keeps running: the helper starts again only the API it stopped for
  # the migration, and API N must run again afterwards.
  read -r release digest < <(check_update)
  update_apply failing-migration "$release" "$digest" contained
  # A render or verify failure before the migration is contained the same way;
  # only the migrator's own lines show that it applied this migration and that
  # it failed (the migrator reports the failure, not the SQL error text). The
  # helper runs in the candidate's launcher container and the migration's
  # output reaches that container's log, which may be followed for a moment
  # after the CLI returns.
  local deadline=$((SECONDS + 60))
  until grep -qsF "9000_update_smoke_failing_migration" "$work"/launcher-failing-migration-*.log &&
    grep -qsF "Database migration failed" "$work"/launcher-failing-migration-*.log; do
    ((SECONDS < deadline)) || fail "the update was contained before its migration ran"
    sleep 2
  done
  assert_stack_healthy
  assert_release_images update-smoke-r1
  assert_last_update_outcome contained
  [[ "$(current_generation)" == "$generation_before" ]] ||
    fail "the original configuration generation is not current"
  [[ "$(database_migration_head)" == "$(release_one_migration_head)" ]] ||
    fail "the database left release N's migration head"
}

# The migration outlasts the API's health window. The helper migrates before it
# replaces the API, so the window does not bound it and the update succeeds.
case_slow_migration() {
  step "Case: the next release's migration takes six minutes"
  install_release_one
  make_release_with_migration slow-migration \
    'SET LOCAL statement_timeout = 0;--> statement-breakpoint
SELECT pg_sleep(360);'
  stop_api
  read -r release digest < <(check_update)
  update_timeout_seconds=1800 update_apply slow-migration "$release" "$digest" committed
  assert_stack_healthy
  assert_release_images "$release"
  assert_last_update_outcome committed
  [[ "$(database_migration_head)" == "$migration_head_when" ]] ||
    fail "the database is not at $release's migration head"
}

# The migration commits and API N+1 never becomes healthy, so the update ends
# partial and the API stays down. The apply runs the helper in its own process,
# so it ends by itself once the update is partial and leaves the update open.
# The web app reports the failed update, and the host CLI reverts to N from the
# pre-update backup without the API. The API runs when the update starts: the
# migration stops it, as an update from a running instance does.
case_unhealthy_after_migration() {
  step "Case: the new API image is unhealthy after its migration"
  install_release_one
  # The server command never answers the healthcheck; the helper's migration
  # passes its own command and still runs.
  EXTRA_api='CMD ["node", "-e", "setInterval(() => {}, 1e9)"]' make_release_with_migration \
    unhealthy-after-migration 'CREATE TABLE "update_smoke_reverted" ("id" integer PRIMARY KEY);'
  read -r release digest < <(check_update)

  # Twenty-five minutes cover the backup, the migration and the helper's wait
  # for the API's health. The apply must end partial, say that the update is
  # still open and audit that end.
  update_timeout_seconds=1500 update_apply after-migration "$release" "$digest" partial backup
  assert_open_update_outcome partial
  [[ "$(database_migration_head)" == "$migration_head_when" ]] ||
    fail "the migration of $release did not commit"
  ! api_answers || fail "the API answers although API N+1 is unhealthy"

  step "Read the maintenance page's update status"
  local page
  page="$(curl --silent --show-error --insecure --fail --max-time 30 https://localhost/update-status)" ||
    fail "the web app did not answer /update-status"
  BODY="$page" RELEASE="$release" node -e '
    const status = JSON.parse(process.env.BODY);
    if (status.state !== "failed" || status.toRelease !== process.env.RELEASE)
      throw Error(`unexpected update status: ${process.env.BODY}`);
  ' || fail "the maintenance page does not report the failed update to $release"

  step "Revert to release N from the host"
  revert_after_migration "$release"
  assert_stack_healthy
  api_answers || fail "API N does not answer after the revert"
  assert_release_images update-smoke-r1
  assert_last_update_outcome reverted
  [[ "$(database_migration_head)" == "$(release_one_migration_head)" ]] ||
    fail "the database is not at release N's migration head after the revert"
  [[ "$(postgis_query "SELECT to_regclass('public.update_smoke_reverted') IS NULL")" == t ]] ||
    fail "the reverted migration's table is still there"
  # The revert's restore replayed the erasure journal and recorded itself.
  [[ "$(postgis_query "SELECT count(*) FROM public.restore_replay_pending")" == 0 ]] ||
    fail "the revert's restore left its replay marker"
  assert_attention backup-restored
}

# The next release's agent and helper carry a changed definition of a
# release-pinned service (web gains a variable) and a new image pin for an
# engine (well-known). The update applies both in its window, and nothing is
# drifted afterwards.
case_definition_change() {
  step "Case: the next release changes a definition and an engine pin"
  derive_engine_image well-known ""
  install_release_one
  local patches
  patches="$(IMAGE="$engine_image" TAG="$engine_tag" DIGEST="$engine_digest" node -e '
    console.log(JSON.stringify({
      web: { environment: { OPENMAPX_UPDATE_SMOKE_DEFINITION: "changed" } },
      "well-known": { image: process.env.IMAGE, tag: process.env.TAG, digest: process.env.DIGEST },
    }));
  ')"
  publish_release_with_services "$patches"
  stop_api
  read -r release digest < <(check_update)
  update_apply definition-change "$release" "$digest" committed
  assert_stack_healthy
  assert_release_images "$release"
  local web_env
  web_env="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' \
    "$(service_containers web | head -1)")" || fail "the web container cannot be inspected"
  grep -qx "OPENMAPX_UPDATE_SMOKE_DEFINITION=changed" <<<"$web_env" ||
    fail "web does not run $release's definition"
  [[ "$(image_id_of well-known)" == "$engine_id" ]] ||
    fail "well-known does not run the image $release pins"

  step "Check that no service drifted"
  logged drift-status launcher_cli services recover-due || fail "could not publish updated service status"
  local deadline=$((SECONDS + 120)) body
  until body="$(admin_api GET /api/admin/system)" &&
    BODY="$body" node -e 'process.exit(JSON.parse(process.env.BODY).drift?.count === 0 ? 0 : 1)'; do
    ((SECONDS < deadline)) || fail "services drifted after the update: ${body:-no answer}"
    sleep 10
  done
  assert_launcher_update_status committed
}

# Prints the launcher from the ops-agent image the current generation names for
# the CLI, now the updated release's, as an operator installs a new release's
# launcher, and runs `openmapx update status` through it: the CLI then runs in
# that image, not from the checkout. The newest update must have ended with the
# outcome. The launcher runs as the state's owner, so it is started with sudo
# when that is not this user.
assert_launcher_update_status() {
  local outcome="$1" image launcher="$work/openmapx-launcher" output
  step "Read the update status through the updated release's launcher"
  set_state_runner
  image="$(current_cli_image)"
  print_launcher "$image" "$launcher"
  output="$(cd "$root" && ${state_runner[@]+"${state_runner[@]}"} env OPENMAPX_ROOT_DIR="$root" "$launcher" update status 2>&1)" ||
    fail "openmapx update status through the launcher failed: $output"
  if ! grep -qF "No update is open." <<<"$output" || ! grep -qF ", ended $outcome." <<<"$output"; then
    fail "the launcher's CLI does not report the update as ended $outcome: $output"
  fi
}

# Every container that started the derived engine image since the given time
# (seconds) is the PostgreSQL guard's probe: it carries the probe label and is
# no Compose service. A probe removes itself, so its start event is read rather
# than the container; the image an event names is resolved to its ID, whichever
# reference form the start used.
assert_engine_image_only_probed() {
  local since="$1" events id image probe service
  events="$(docker events --since "$since" --until "$(date +%s)" --filter type=container --filter event=start \
    --format '{{.Actor.ID}}|{{index .Actor.Attributes "image"}}|{{index .Actor.Attributes "openmapx.engine-probe"}}|{{index .Actor.Attributes "com.docker.compose.service"}}')" ||
    fail "could not read the container start events of the update"
  while IFS='|' read -r id image probe service; do
    [[ -n "$id" && -n "$image" ]] || continue
    [[ "$(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null)" == "$engine_id" ]] || continue
    [[ -n "$probe" && -z "$service" ]] ||
      fail "container ${id:0:12} started the PostgreSQL 19 image (probe label '$probe', service '$service')"
  done <<<"$events"
}

# The next release pins a PostGIS image that declares the next PostgreSQL major
# against release N's volume, which holds an 18 cluster. The update holds the
# service on its image and raises engine-data-format:postgis; the derived image
# never runs the service (the guard's read-only probe is not the service).
case_postgres_major() {
  step "Case: the next release pins a PostgreSQL major the volume does not hold"
  derive_engine_image postgis "ENV PG_MAJOR=19"
  install_release_one
  local postgis_before postgis_container_before patches container since
  postgis_before="$(image_id_of postgis)"
  postgis_container_before="$(service_containers postgis | head -1)"
  patches="$(IMAGE="$engine_image" TAG="$engine_tag" DIGEST="$engine_digest" node -e '
    console.log(JSON.stringify({
      postgis: { image: process.env.IMAGE, tag: process.env.TAG, digest: process.env.DIGEST },
    }));
  ')"
  publish_release_with_services "$patches"
  stop_api
  read -r release digest < <(check_update)
  since="$(date +%s)"
  update_apply postgres-major "$release" "$digest" committed
  assert_stack_healthy
  assert_release_images "$release"
  [[ "$(image_id_of postgis)" == "$postgis_before" ]] || fail "postgis was not held on its image"
  [[ -n "$postgis_container_before" &&
    "$(service_containers postgis | head -1)" == "$postgis_container_before" ]] ||
    fail "the postgis container was recreated"
  assert_engine_image_only_probed "$since"
  while IFS= read -r container; do
    [[ -n "$container" ]] || continue
    [[ "$(docker inspect --format '{{.Image}}' "$container")" != "$engine_id" ]] ||
      fail "a container of the project runs the PostgreSQL 19 image"
  done < <(project_containers)

  step "Wait for engine-data-format:postgis"
  local deadline=$((SECONDS + 600))
  until attention_has "engine-data-format:postgis"; do
    ((SECONDS < deadline)) || fail "engine-data-format:postgis was not raised within ten minutes"
    sleep 10
  done
}

# Installs N from the published stable release and updates it to this
# checkout's build through the stable release's launcher, so the first real
# upgrade is rehearsed every night once a stable release exists. The API keeps
# running, as on an instance updated in the ordinary way.
case_real_previous_release() {
  step "Case: update from the published stable release"
  local stable="ghcr.io/openmapx/release-manifest:stable" container manifest_dir sequence inspect_error
  # Only a manifest the registry does not know is skipped; a rate limit, an
  # authentication or a network error fails the case.
  if ! inspect_error="$(docker manifest inspect "$stable" 2>&1 >/dev/null)"; then
    if [[ "${UPDATE_SMOKE_PRELAUNCH:-}" == 1 &&
      ( "$inspect_error" == "no such manifest: $stable" || "$inspect_error" == "manifest unknown" ) ]]; then
      echo "::notice title=update-smoke::Skipped the published-release case: $stable does not resolve yet"
      return 0
    fi
    fail "could not inspect $stable: $inspect_error"
  fi
  docker pull --quiet "$stable" >/dev/null || fail "could not pull $stable"
  manifest_dir="$work/stable-manifest"
  mkdir -p "$manifest_dir"
  container="$(docker create "$stable" true)" || fail "could not read $stable"
  if ! docker cp "$container:/release-manifest.json" "$manifest_dir/release-manifest.json" >/dev/null; then
    docker rm --force "$container" >/dev/null 2>&1 || true
    fail "$stable holds no release manifest"
  fi
  docker rm --force "$container" >/dev/null 2>&1 || true
  sequence="$(node -e '
    const manifest = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    console.log(manifest.sourceSequence);
  ' "$manifest_dir/release-manifest.json")" || fail "could not read the stable release's sourceSequence"

  step "Install the stable release"
  reset_project
  configure_environment
  # Older stable releases require a transit selection even for a basic map.
  set_env TRANSITOUS_COUNTRIES de
  set_env TRANSITOUS_SYNC_CRON disabled
  set_env OPENMAPX_RELEASE stable
  set_env OPENMAPX_RELEASE_MANIFEST_REPOSITORY ghcr.io/openmapx/release-manifest
  disable_background_maintenance
  logged release-stable openmapx compose release || fail "compose release of $stable failed"
  start_pinned_release -stable
  create_admin_session

  # This checkout's build, newer than the stable release, on the main channel
  # of the local registry.
  set_env OPENMAPX_RELEASE main
  set_env OPENMAPX_RELEASE_MANIFEST_REPOSITORY "$registry/release-manifest"
  release_counter=0
  release_sequence_base="$sequence"
  publish_release
  release_sequence_base=1000
  read -r release digest < <(check_update)
  update_apply real-previous "$release" "$digest" committed
  assert_stack_healthy
  assert_release_images "$release"
  assert_last_update_outcome committed
}

# Simulate a platform bump on two channel builds of the same protocol.
# Keep both host records pinned to the same bytes. Only the service
# requirement changes, with the old containers deliberately left running.
retire_extension_services() {
  step "Make the extension one the next release cannot run"
  local agent
  agent="$(agent_container)"
  [[ -n "$agent" ]] || fail "no operations agent runs"
  docker stop --time 30 "$agent" >/dev/null || fail "could not stop the operations agent"
  with_agent_journal '
    const fs = require("node:fs");
    const path = require("node:path");
    const { createHash } = require("node:crypto");
    const extension = "'"$extension_id"'";
    const store = "/journal/community";
    const parentFile = path.join("/journal/extensions", extension + ".json");
    const parent = JSON.parse(fs.readFileSync(parentFile,"utf8"));
    if(parent.pending) throw Error("extension change pending");
    let rewritten = 0;
    for (const name of fs.readdirSync(store)) {
      const match = /^\.repository-([a-f0-9]{16})\.json$/.exec(name);
      if (!match) continue;
      const recordPath = path.join(store, name);
      const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
      if (record.extensionId !== extension || !Array.isArray(record.manifests)) continue;
      if (record.pending !== null) throw Error(`repository ${match[1]} has an unsettled change`);
      for (const manifest of record.manifests) {
        const file = path.join(store, match[1], manifest.path, "service.json");
        const service = JSON.parse(fs.readFileSync(file, "utf8"));
        service.platform = "9.0";
        const bytes = Buffer.from(`${JSON.stringify(service, null, 2)}\n`);
        fs.writeFileSync(file, bytes);
        manifest.sha256 = createHash("sha256").update(bytes).digest("hex");
        rewritten += 1;
      }
      // Repin the test fixture exactly as the host hashes a sorted file inventory.
      parent.next.repositories[match[1]].digest = createHash("sha256")
        .update(JSON.stringify(record.manifests, ["path","sha256"])).digest("hex");
      const mode = fs.statSync(recordPath).mode & 0o777;
      fs.writeFileSync(`${recordPath}.update-smoke`, JSON.stringify(record), { mode });
      fs.renameSync(`${recordPath}.update-smoke`, recordPath);
    }
    fs.writeFileSync(parentFile, JSON.stringify(parent));
    if (rewritten === 0) throw Error(`no recorded service manifest of ${extension}`);
  ' "$agent" || fail "could not rewrite the recorded manifests of $extension_id"
  docker start "$agent" >/dev/null || fail "could not start the operations agent again"
  assert_stack_healthy
}

# Pin two public releases in this disposable installation's catalogue.
# Preserve the source identity, trust, withdrawals and critical advisories.
catalog_redis() {
  docker exec -i "$(service_containers redis)" sh -ec '
    export REDISCLI_AUTH="$(cat /run/secrets/redis-password)"
    exec redis-cli --raw "$@"
  ' sh "$@"
}

pin_extension_release() {
  catalog_redis GET extstore:catalog | node -e '
    const catalog = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const [id, release, mode] = process.argv.slice(1);
    const entry = catalog.entries.find(item => item.id === id);
    if (!entry) throw Error(id + " is missing from the store");
    const pin = require("./scripts/ci/extension-acceptance.json").extensions[id];
    const {manifest, manifestSha256, version} = release === "previous" ? pin.previous : pin;
    Object.assign(entry, {version, manifest, manifestSha256: mode === "corrupt" ? "0".repeat(64) : manifestSha256});
    process.stdout.write(JSON.stringify(catalog));
  ' "$1" "$2" "${3:-}" | catalog_redis -x SET extstore:catalog | grep -qx OK ||
    fail "could not stage the reviewed store release"
}

reviewed_extension_update() {
  local id="$1" preview parent previous old_version new_version
  parent="$infra/state/ops-agent/extensions/$id.json"
  read -r old_version new_version < <(node -e '
    const pin = require("./scripts/ci/extension-acceptance.json").extensions[process.argv[1]];
    console.log(JSON.stringify(pin.previous.version), JSON.stringify(pin.version));
  ' "$id")
  step "Review and update $id from $old_version to $new_version"
  extension_confirmation "$id" >/dev/null || fail "could not load the store"
  pin_extension_release "$id" previous
  install_case_extension "$id" --set instanceId=smoke.example.org
  [[ "$(installed_extension_field "$id" installedVersion)" == "$old_version" ]] || fail "wrong initial version"
  previous="$(sha256sum "$parent")"
  pin_extension_release "$id" current
  preview="$(extension_confirmation "$id")" || fail "update review failed"
  step "Expect the update to refuse a changed manifest digest"
  pin_extension_release "$id" current corrupt
  if logged changed-digest openmapx ext update "$id" --confirmation "$preview"; then
    fail "update accepted the wrong manifest digest"
  fi
  grep -qF 'manifestSha256' "$work/changed-digest.log" || fail "update did not report a manifest digest mismatch"
  [[ "$(sha256sum "$parent")" == "$previous" ]] || fail "digest refusal changed the installation"
  pin_extension_release "$id" current

  step "Expect the update to undo preparation when backup fails"
  # Invalid retention makes the real backup writer refuse before stopping services.
  cp -p "$env_file" "$work/before-backup.env"
  set_env RETENTION_BACKUP_DAYS 0
  if logged backup-refused openmapx ext update "$id" --confirmation "$preview"; then
    fail "update continued without its backup"
  fi
  mv "$work/before-backup.env" "$env_file"
  grep -q 'Extension preparation was undone' "$work/backup-refused.log" || fail "backup failure did not undo preparation"
  [[ "$(sha256sum "$parent")" == "$previous" ]] || fail "backup refusal changed the installation"
  assert_services_healthy "${extension_services[@]}"
  step "Apply the reviewed update of $id to $new_version"
  openmapx ext update "$id" --confirmation "$preview" || fail "reviewed update failed"
  [[ "$(installed_extension_field "$id" installedVersion)" == "$new_version" ]] || fail "wrong updated version"
  assert_services_healthy "${extension_services[@]}"
  # Every named volume in the pinned 0.9.0 release opts out of backup.
  # Its only persistent backup source is the platform database.
  node - "$id" "$infra/backups/pre-extension-update-$id-"*/manifest.json <<'JS'
const {readFileSync} = require("node:fs");
const [id, path] = process.argv.slice(2);
if (process.argv.length !== 4) throw Error("expected exactly one extension backup");
const backup = JSON.parse(readFileSync(path, "utf8"));
if (backup.scope !== "services" || backup.labels["openmapx.extension"] !== id ||
    backup.labels["openmapx.purpose"] !== "pre-extension-update" ||
    backup.services.length !== 1 || backup.services[0].id !== "postgis" ||
    backup.components.length !== 1 || backup.components[0].kind !== "database" ||
    backup.components[0].service !== "postgis") throw Error("wrong extension backup scope or labels");
JS
}

# An installed extension the new release cannot run does not stop the update:
# the release holds it back, reports the problem and leaves its data, and it
# can be uninstalled with its data while it is disabled. The releases of this
# smoke are channel builds, which publish no extension protocol, so the apply
# says before it changes anything that it could not check the installed
# extensions, and goes on. The extension is the one
# UPDATE_SMOKE_INCOMPATIBLE_EXTENSION names: a catalogue id or the HTTPS URL of
# an extension.json with at least one service that has a named volume.
case_upgrade_with_incompatible_extension() {
  step "Case: update with an extension the new release cannot run"
  local release digest item
  install_release_one
  if [[ "${UPDATE_SMOKE_REVIEWED_EXTENSION:-}" == 1 ]] && node -e 'process.exit(require("./scripts/ci/extension-acceptance.json").extensions[process.argv[1]]?.previous ? 0 : 1)' "$UPDATE_SMOKE_INCOMPATIBLE_EXTENSION"; then
    reviewed_extension_update "$UPDATE_SMOKE_INCOMPATIBLE_EXTENSION"
  else
    install_case_extension "$UPDATE_SMOKE_INCOMPATIBLE_EXTENSION" --set instanceId=smoke.example.org
  fi
  item="extension-incompatible:$extension_id"
  retire_extension_services
  publish_release
  read -r release digest < <(check_update)
  update_apply incompatible "$release" "$digest" committed
  grep -qF "cannot check your installed extensions in advance" "$work/update-incompatible.log" ||
    fail "the apply did not say that it could not check the installed extensions"
  assert_stack_healthy
  [[ "$(image_id_of ops-agent)" == "$(expected_image_id ops-agent "$release")" ]] ||
    fail "the operations agent does not run $release"
  step "Check the hold before the operator disables the extension"
  # If the replacement API starts during an open update, it defers the
  # compatibility warning until its next reconciliation five minutes later.
  wait_for_attention present "$item" 600
  [[ "$(installed_extension_field "$extension_id" enabled)" == true ]] ||
    fail "The hold changed the operator decision"
  assert_services_healthy "${extension_services[@]}"
  admin_api GET /api/admin/integrations | node -e '
    const fs = require("node:fs");
    const parent = JSON.parse(fs.readFileSync(process.argv[1]));
    const live = JSON.parse(fs.readFileSync(0));
    const ids = Object.keys(parent.next.integrations);
    if ((!ids.length && require("./scripts/ci/extension-acceptance.json").extensions[parent.id]) || !ids.every(id => live.some(row =>
      row.id === id && row.enabled === false &&
      (row.loadState === "incompatible" || (row.loadState === "failed" && row.loadErrorPhase === "platform"))
    ))) process.exit(1);
  ' "$infra/state/ops-agent/extensions/$extension_id.json" || fail "Incompatible integrations were not held back"
  openmapx ext disable "$extension_id"
  assert_services_removed "${extension_services[@]}"
  assert_extension_volumes_kept
  openmapx ext remove "$extension_id"
  openmapx ext purge "$extension_id" --yes
  [[ "$(installed_extension_field "$extension_id" enabled)" == absent ]] ||
    fail "$extension_id is still installed"
  ! attention_has "$item" || fail "the attention item $item was not resolved"
  [[ -z "$(extension_volumes "$extension_id")" ]] || fail "a volume of $extension_id is left"
}

diagnostics_dir="${UPDATE_SMOKE_DIAGNOSTICS_DIR:-}"

# Writes what explains a failed case into $diagnostics_dir, before the install
# smoke's cleanup removes the containers: the latest administrative jobs as the
# API reports them (status, error and result, and each unfinished job alone with
# its observation), the CLI's and each followed launcher container's output,
# the host's update records and control audit, the update status as the host
# CLI reads it, every container's state, and the logs of the roles, of every
# launcher container of this instance still running and of every configuration
# and release helper, including exited ones. Secrets and environment files are
# not copied; the session cookie is only read by curl.
dump_diagnostics() {
  [[ -n "$diagnostics_dir" ]] || return 0
  mkdir -p "$diagnostics_dir"
  echo "--- writing update smoke diagnostics to $diagnostics_dir ---" >&2
  {
    echo "failed during: $current_step"
    echo "release counter: $release_counter"
  } >"$diagnostics_dir/summary.txt"
  if [[ -s "$work/cookies" ]]; then
    curl --silent --insecure --max-time 30 --cookie "$work/cookies" \
      --header "origin: https://localhost" \
      "https://localhost/api/admin/jobs?limit=10" >"$diagnostics_dir/admin-jobs.json" 2>&1 || true
    node -e '
      const jobs = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      for (const job of jobs.jobs ?? jobs.items ?? jobs ?? [])
        console.log([job.id, job.type, job.status, job.error ?? "", JSON.stringify(job.result ?? null)].join("\t"));
    ' "$diagnostics_dir/admin-jobs.json" >"$diagnostics_dir/admin-jobs.tsv" 2>/dev/null || true
    # Each unfinished or failed job as the API describes it alone, with its
    # internal observation (state, reason, next check).
    local job_id
    while IFS=$'\t' read -r job_id _ job_status _; do
      [[ -n "$job_id" && "$job_status" != "success" ]] || continue
      curl --silent --insecure --max-time 30 --cookie "$work/cookies" \
        --header "origin: https://localhost" \
        "https://localhost/api/admin/jobs/$job_id" >"$diagnostics_dir/admin-job-$job_id.json" 2>&1 || true
    done <"$diagnostics_dir/admin-jobs.tsv"
  fi
  # The CLI's output, each followed launcher container's and which ones were followed.
  cp "$work"/*.log "$work"/launchers-* "$work"/launcher-ledger "$diagnostics_dir/" 2>/dev/null || true
  # The host's records of each update (release, phase, outcome, attempts; no
  # secret) and the control audit, read as the state's owner.
  if [[ -d "$root/$infra/state/ops-agent" ]]; then
    ${state_runner[@]+"${state_runner[@]}"} tar -C "$root/$infra/state/ops-agent" -cf - release-updates \
      control-audit.jsonl 2>/dev/null | tar -C "$diagnostics_dir" -xf - 2>/dev/null || true
  fi
  # The open or last update as the host CLI reads it, without the API: through
  # the installed launcher once a case installed one.
  if ((${#launcher_argv[@]} > 0)); then
    (cd "$root" && timeout --kill-after=10 60 "${launcher_argv[@]}" update status) \
      >"$diagnostics_dir/update-status.txt" 2>&1 || true
  elif [[ -f "$env_file" ]]; then
    timeout 60 pnpm --silent openmapx update status >"$diagnostics_dir/update-status.txt" 2>&1 || true
  fi
  docker ps --all --format 'table {{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}' \
    >"$diagnostics_dir/containers.txt" 2>&1 || true
  local container name
  while IFS= read -r container; do
    [[ -n "$container" ]] || continue
    name="$(docker inspect --format '{{.Name}}' "$container" 2>/dev/null | tr -d /)"
    docker logs --tail 400 "$container" >"$diagnostics_dir/logs-${name:-$container}.txt" 2>&1 || true
  done < <(
    docker ps --all --quiet --filter "label=com.docker.compose.project=$project" \
      --filter "label=com.docker.compose.service=ops-agent"
    docker ps --all --quiet --filter "label=com.docker.compose.project=$project" \
      --filter "label=com.docker.compose.service=api"
    docker ps --all --quiet --filter "label=com.docker.compose.project=$project" \
      --filter "label=com.docker.compose.service=data-manager"
    docker ps --all --quiet --filter "name=openmapx-release-helper-"
    launcher_containers any | cut -d" " -f1
  )
}

# Writes the diagnostics of a failure, stops the follower and every launcher
# container this run followed that still runs as one of this instance's (an
# apply that outlived its CLI would go on changing the stack being removed;
# another instance's and one this run did not start are left alone), removes
# the registries, then runs the install smoke's cleanup with the original exit
# status.
update_exit() {
  local status=$?
  if ((status != 0)); then dump_diagnostics || true; fi
  stop_follower
  stop_own_launchers
  stop_loopback_registry
  docker rm --force "$registry_name" >/dev/null 2>&1 || true
  on_exit "$status"
}

update_main() {
  step "Check preconditions"
  local tool
  for tool in docker node openssl pnpm curl awk git readlink stat tar timeout; do
    command -v "$tool" >/dev/null || fail "$tool is required"
  done
  docker info >/dev/null 2>&1 || fail "the Docker daemon is not reachable"
  require_fresh_project

  work="$(mktemp -d)"
  trap update_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  build_images
  pull_third_party_images
  start_registry
  local name
  for name in $cases; do
    "case_$name"
  done
  if [[ -n "${UPDATE_SMOKE_INCOMPATIBLE_EXTENSION:-}" ]]; then
    case_upgrade_with_incompatible_extension
  fi
  step "Done"
  echo "Update smoke check passed: $cases"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  update_main "$@"
fi
