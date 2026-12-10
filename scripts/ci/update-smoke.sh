#!/usr/bin/env bash
# Updates a real installation through a local registry and requires the
# documented behaviour of a self-update and of updates that fail part way.
#
#   scripts/ci/update-smoke.sh
#
# Release N is built from this checkout and pushed to a registry:2 container at
# localhost:5000/openmapx. The operations agent inspects release manifests with
# its own Docker CLI, inside its container, so before each update the agent is
# given what a production registry has without help:
#   - TLS: `docker manifest inspect` never falls back to plain HTTP, not even for
#     localhost. The registry serves a throwaway certificate, which the agent's
#     CLI trusts through /etc/docker/certs.d; the Docker daemon accepts it for
#     localhost without that.
#   - an address: localhost is the agent's container, so a forwarder in its
#     network namespace passes localhost:5000 on to the registry, which listens
#     on the host's network.
# The agent then inspects the candidate's image exactly as the update does, and
# the case fails at once, with the CLI's error, if it cannot.
#
# Each later release is the previous release's images with one more label (a
# new digest each), plus a release manifest. Every case starts from a fresh
# installation of N, selected through the release channel
# exactly as an operator's installation is:
#
#   happy      an authenticated `update apply` to N+1 succeeds, every role runs
#              the N+1 image and the operations agent is recreated last. The
#              agent's journal also holds two rows in an operation shape no
#              release accepts, as rows of a release with another operation
#              schema are: one finished configuration apply with the
#              settlement every release reads, one the agent was stopped in.
#              Both agents start on them, the finished row is kept as written
#              and the other fails as needing recovery
#   unhealthy  N+1's API image fails its health check: the update does not
#              succeed, nothing after the API and not the agent is recreated,
#              `openmapx update status` reports rolled_back, and agent N,
#              started again, leaves `openmapx control status` settled
#
# UPDATE_SMOKE_LIFECYCLE=1 adds these cases, which take long enough that only
# the nightly and manually dispatched runs set it:
#
#   migration                  N+1's API image carries one more migration; the
#                              helper applies it and N+1 runs at its head
#   failing_migration          the extra migration raises: the update ends
#                              contained, API N runs again, nothing else was
#                              replaced and the original generation is current
#   slow_migration             the migration takes six minutes, longer than the
#                              API's health window; the update succeeds
#   unhealthy_after_migration  with the pre-update backup, the migration commits
#                              and API N+1 is unhealthy: the update ends partial,
#                              the web app's /update-status reports the failure,
#                              and `openmapx update revert --yes` brings back
#                              API N on N's schema while the API is down
#   definition_change          N+1 changes a release-pinned service's definition
#                              and an engine's image pin: both run afterwards and
#                              nothing is drifted; `openmapx update status`,
#                              run through the launcher N+1's ops-agent image
#                              prints, reports the update committed
#   postgres_major             N+1 pins a PostGIS image of the next PostgreSQL
#                              major against the 18 volume: the service is held
#                              on its image and its container kept,
#                              engine-data-format:postgis is raised, and only
#                              the guard's probe ever starts the new image
#   real_previous_release      N is the published stable release from GHCR and
#                              N+1 this checkout's build; skipped while
#                              release-manifest:stable does not resolve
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
# UPDATE_SMOKE_CASES selects cases (default: happy and unhealthy, followed by
# the lifecycle cases when UPDATE_SMOKE_LIFECYCLE=1, in the order above).
# UPDATE_SMOKE_INCOMPATIBLE_EXTENSION names an extension for one more case, run
# after the selected ones: it is installed on N, made one that N+1 cannot run,
# and must be disabled, not deleted, by the update; empty or unset skips it.
# INSTALL_SMOKE_SKIP_BUILD=1 reuses images already tagged as the manifests name them.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/ci/install-smoke.sh
source "$root/scripts/ci/install-smoke.sh"

registry_name="openmapx-update-smoke-registry"
forwarder_name="openmapx-update-smoke-registry-forwarder"
registry_image="registry:2.8.3"
registry="localhost:5000/openmapx"
loopback_registry_name="openmapx-update-smoke-loopback-registry"
loopback_registry="127.0.0.1/openmapx-update-smoke"
release_counter=0
# A release's sourceSequence is this plus its counter.
release_sequence_base=1000
registry_certs=""
update_timeout_seconds="${UPDATE_SMOKE_UPDATE_TIMEOUT_SECONDS:-1200}"
release_images=(api web data-manager ops-agent transitous-runner)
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
  stop_registry_forwarder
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

# The operations agent's container as it runs now; the self-update replaces it.
agent_container() {
  docker ps --quiet --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=ops-agent" | head -1
}

# Gives the running operations agent what it needs to reach the registry as it
# reaches a production one, then checks it does with the candidate's image:
#   - the registry's certificate in /etc/docker/certs.d/localhost:5000, which
#     its Docker CLI trusts;
#   - a forwarder on localhost:5000 in its network namespace, to the registry
#     on the host through the agent network's gateway. It runs on the agent's
#     own image, which has Node.
# Called before every update, so a recreated agent gets both again.
prepare_agent_registry_access() {
  local release="$1" agent image gateway reference output
  stop_registry_forwarder
  agent="$(agent_container)"
  [[ -n "$agent" ]] || fail "no operations agent runs to give registry access to"
  docker exec --interactive --user 0 "$agent" sh -c \
    'mkdir -p /etc/docker/certs.d/localhost:5000 && cat >/etc/docker/certs.d/localhost:5000/ca.crt' \
    <"$registry_certs/registry.crt" || fail "could not give the operations agent the registry certificate"
  image="$(docker inspect --format '{{.Image}}' "$agent")"
  gateway="$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.Gateway}} {{end}}' "$agent")"
  gateway="${gateway%% *}"
  [[ -n "$gateway" ]] || fail "the operations agent has no network gateway"
  docker run --detach --name "$forwarder_name" --network "container:$agent" --no-healthcheck \
    --entrypoint node "$image" -e '
    const net = require("node:net");
    const [, host, port] = process.argv;
    for (const address of ["127.0.0.1", "::1"])
      net
        .createServer((client) => {
          const upstream = net.connect(Number(port), host);
          client.pipe(upstream).pipe(client);
          upstream.on("error", () => client.destroy());
          client.on("error", () => upstream.destroy());
        })
        .on("error", (error) => {
          if (address === "127.0.0.1") throw error;
        })
        .listen(Number(port), address);
  ' "$gateway" 5000 >/dev/null || fail "could not start the registry forwarder for the operations agent"
  # While the registry is up (not in the outage case), the agent's own Docker
  # CLI must read the candidate's image from it, as the update's download does.
  registry_up || return 0
  reference="$registry/ops-agent:$release"
  local deadline=$((SECONDS + 30))
  until output="$(docker exec "$agent" timeout 20 docker manifest inspect "$reference" 2>&1)"; do
    ((SECONDS < deadline)) ||
      fail "the operations agent cannot read $reference from the registry: $(head -3 <<<"$output")"
    sleep 1
  done
}

stop_registry_forwarder() { docker rm --force "$forwarder_name" >/dev/null 2>&1 || true; }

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
  for name in "${release_images[@]}"; do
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
  docker push --quiet "$registry/release-manifest:$release" >/dev/null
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

install_release_one() {
  stop_registry_forwarder
  reset_project
  configure_environment
  set_env OPENMAPX_RELEASE main
  set_env OPENMAPX_RELEASE_MANIFEST_REPOSITORY "$registry/release-manifest"
  # The first notable-places build starts right after the installation, runs
  # for minutes and holds the data-manager target: an update meanwhile is
  # refused (reported as a generic runtime failure). Each case tests the update.
  set_env NOTABLE_PLACES_REFRESH_CRON off
  release_counter=0
  publish_release
  step "Install release N"
  logged release openmapx compose release || fail "compose release failed"
  logged render openmapx compose render || fail "compose render failed"
  logged start openmapx services start postgis redis traefik api data-manager ||
    fail "services start failed"
  logged up openmapx compose up || fail "compose up failed"
  assert_stack_healthy
  [[ "$(image_id_of api)" == "$(expected_image_id api update-smoke-r1)" ]] ||
    fail "the API does not run release N"
  create_admin_session
}

# Checks the published release and prints "<release id> <manifest digest>".
check_release() {
  local output release digest
  output="$(openmapx compose release --check 2>&1)" || fail "compose release --check failed: $output"
  release="$(sed -nE 's/.*Checked release: ([A-Za-z0-9._-]+).*/\1/p' <<<"$output" | head -1)"
  digest="$(sed -nE 's/.*Manifest digest: (sha256:)?([a-f0-9]{64}).*/\2/p' <<<"$output" | head -1)"
  [[ -n "$release" && -n "$digest" ]] || fail "could not read the checked release from: $output"
  echo "$release $digest"
}

# Runs the authenticated update to the checked release. Returns its status.
#   update_apply <name> <release> <digest> [backup]
# Only with "backup" does the update take the pre-update backup. A case that
# crosses the instance's daily backup slot can meet the scheduled backup: when
# the API refused the update for a running backup job, the update waits for
# that job and is applied once more. Every other refusal fails as it is.
update_apply() {
  local name="$1" release="$2" digest="$3" status=0 follower backup_job options=(--no-backup)
  [[ "${4:-}" != backup ]] || options=()
  prepare_agent_registry_access "$release"
  follow_helpers "$name" &
  follower=$!
  update_apply_once "$name" "$release" "$digest" ${options[@]+"${options[@]}"} || status=$?
  if ((status != 0 && status != 124)) && backup_job="$(update_refused_by_backup_job "$name")"; then
    echo "The update was refused while backup job $backup_job runs; applying it again after that job"
    wait_for_backup_job "$backup_job"
    status=0
    update_apply_once "$name" "$release" "$digest" ${options[@]+"${options[@]}"} || status=$?
  fi
  kill "$follower" 2>/dev/null || true
  wait "$follower" 2>/dev/null || true
  return "$status"
}

# One `update apply` with a fresh receipt; the CLI's output is kept in
# $work/update-<name>.log. Returns its status.
#   update_apply_once <name> <release> <digest> [<option>...]
update_apply_once() {
  local name="$1" release="$2" digest="$3" status=0
  shift 3
  rm -f "$work/receipt-$name"
  # The CLI observes an update for up to an hour. One that has not finished
  # after update_timeout_seconds has stalled; the case fails then, with the
  # diagnostics of the stall.
  NODE_TLS_REJECT_UNAUTHORIZED=0 logged "update-$name" timeout "$update_timeout_seconds" \
    pnpm --silent openmapx update apply \
    --release-id "$release" --digest "$digest" --session-file "$cookie_file" \
    --receipt "$work/receipt-$name" --api-origin https://localhost "$@" || status=$?
  if ((status == 124)); then
    echo "✗ the update to $release did not finish within ${update_timeout_seconds}s" >&2
  fi
  return "$status"
}

# Prints the active backup job and succeeds when the update's CLI reported
# HTTP 409 while one runs. The API answers an update with 409 naming the job
# that holds the maintenance slot, a backup job among them, but the CLI prints
# only the status, so the job is read from Activity.
#   update_refused_by_backup_job <name>
update_refused_by_backup_job() {
  local name="$1" jobs id
  grep -qF "Administrative API returned HTTP 409" "$work/update-$name.log" || return 1
  jobs="$(admin_api GET "/api/admin/jobs?status=active&limit=200" 2>/dev/null)" || return 1
  id="$(node -e '
    const fs = require("node:fs");
    const { jobs } = JSON.parse(fs.readFileSync(0, "utf8"));
    const job = (Array.isArray(jobs) ? jobs : []).find(
      (entry) => typeof entry?.type === "string" && entry.type.startsWith("backup.") &&
        entry.source === "application" && typeof entry.id === "string",
    );
    if (job) console.log(job.id);
  ' <<<"$jobs" 2>/dev/null)" || return 1
  [[ -n "$id" ]] || return 1
  echo "$id"
}

# Waits until a backup job has ended, however it ended, and fails when it is
# still queued or running after the timeout (default 15 minutes). A request
# that fails counts as not ended yet.
#   wait_for_backup_job <job id> [<timeout seconds>]
wait_for_backup_job() {
  local id="$1" deadline=$((SECONDS + ${2:-900})) body status="unanswered"
  while true; do
    if body="$(admin_api GET "/api/admin/jobs/$id?source=application" 2>/dev/null)"; then
      status="$(node -e '
        const fs = require("node:fs");
        const job = JSON.parse(fs.readFileSync(0, "utf8"));
        console.log(typeof job.status === "string" ? job.status : "unknown");
      ' <<<"$body" 2>/dev/null)" || status="unknown"
    fi
    case "$status" in
      succeeded | failed | cancelled) return 0 ;;
    esac
    ((SECONDS < deadline)) || fail "backup job $id has not ended within the wait (last status: $status)"
    sleep $((deadline - SECONDS < 5 ? deadline - SECONDS : 5))
  done
}

# The agent starts configuration and release helpers with --rm, so their output
# is kept by following each one as it appears.
follow_helpers() {
  local name="$1" seen=" " helper
  while true; do
    for helper in $(
      docker ps --all --quiet --filter "name=openmapx-configuration-handoff-"
      docker ps --all --quiet --filter "name=openmapx-release-helper-"
    ); do
      [[ "$seen" == *" $helper "* ]] && continue
      seen+="$helper "
      docker logs --follow "$helper" >"$work/helper-$name-$helper.log" 2>&1 &
    done
    sleep 1
  done
}

# Order in which helper containers recreated services, from Compose's events.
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
  read -r release digest < <(check_release)
  local since
  since="$(date +%s)"
  update_apply happy "$release" "$digest" || fail "the update to $release failed"
  assert_stack_healthy
  local name
  for name in api data-manager ops-agent web transitous-runner; do
    [[ "$(image_id_of "$name")" == "$(expected_image_id "$name" "$release")" ]] ||
      fail "$name does not run $release"
  done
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
  read -r release digest < <(check_release)
  local agent_before
  agent_before="$(image_id_of ops-agent)"
  # An update that cannot finish is held for the operator; ten minutes cover
  # the helper's wait for the API's health.
  if update_timeout_seconds=600 update_apply unhealthy "$release" "$digest"; then
    fail "the update succeeded although the API is unhealthy"
  fi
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
  until control="$(openmapx control status 2>&1)" &&
    grep -qF "No leases are held." <<<"$control" &&
    ! grep -qE "is open: run openmapx update status|records cannot be read|^Lock |without a final outcome" <<<"$control"; do
    ((SECONDS < deadline)) || fail "openmapx control status is not settled after the rolled_back update: $control"
    sleep 5
  done
}

# Every release-pinned service runs the release's image.
assert_release_images() {
  local release="$1" name
  for name in "${release_images[@]}"; do
    [[ "$(image_id_of "$name")" == "$(expected_image_id "$name" "$release")" ]] ||
      fail "$name does not run $release"
  done
}

# The newest update is closed and ended with the outcome, as the host CLI
# reports it without the API.
assert_last_update_outcome() {
  local outcome="$1" output
  output="$(openmapx update status 2>&1)" || fail "openmapx update status failed: $output"
  if ! grep -qF "No update is open." <<<"$output" || ! grep -qF ", ended $outcome." <<<"$output"; then
    fail "the update did not end $outcome: $output"
  fi
}

# Waits until the open update records the outcome and no helper of it runs:
#   await_open_update_outcome <outcome> <seconds> [<pid of the update CLI>]
# It fails at once when the update closed with another outcome, or when the
# update CLI given has ended while no update was ever recorded.
await_open_update_outcome() {
  local outcome="$1" deadline=$((SECONDS + $2)) cli="${3:-}" output="" cli_ended
  while true; do
    cli_ended=""
    if [[ -n "$cli" ]] && ! kill -0 "$cli" 2>/dev/null; then cli_ended=1; fi
    if output="$(openmapx update status 2>&1)"; then
      if grep -qF "Outcome: $outcome" <<<"$output" &&
        ! grep -qF "A release helper of this update runs." <<<"$output"; then
        return 0
      fi
      if grep -qF "No update is open." <<<"$output"; then
        grep -qF ", ended $outcome." <<<"$output" && return 0
        grep -qF ", ended " <<<"$output" && fail "the update closed without ending $outcome: $output"
        [[ -z "$cli_ended" ]] ||
          fail "the update CLI ended before any update was recorded: $(tail -5 "$work"/update-*.log 2>/dev/null)"
      fi
    fi
    ((SECONDS < deadline)) || fail "the update did not end $outcome within $2 s: $output"
    sleep 10
  done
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

# Applies a release whose API image carries one more migration, applied by the
# release helper before it replaces any service.
case_migration() {
  step "Case: the next release migrates the database"
  install_release_one
  make_release_with_migration migration \
    'CREATE TABLE "update_smoke_migration" ("id" integer PRIMARY KEY);'
  read -r release digest < <(check_release)
  update_apply migration "$release" "$digest" || fail "the update to $release failed"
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
  read -r release digest < <(check_release)
  if update_apply failing-migration "$release" "$digest"; then
    fail "the update succeeded although its migration fails"
  fi
  # A render or verify failure before the migration is contained the same way;
  # only the migrator's own lines show that it applied this migration and that
  # it failed (the migrator reports the failure, not the SQL error text). The
  # helper's log is still being followed for a moment after the CLI returns.
  local deadline=$((SECONDS + 60))
  until grep -qsF "9000_update_smoke_failing_migration" "$work"/helper-failing-migration-*.log &&
    grep -qsF "Database migration failed" "$work"/helper-failing-migration-*.log; do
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
  read -r release digest < <(check_release)
  update_timeout_seconds=1800 update_apply slow-migration "$release" "$digest" ||
    fail "the update to $release failed"
  assert_stack_healthy
  assert_release_images "$release"
  assert_last_update_outcome committed
  [[ "$(database_migration_head)" == "$migration_head_when" ]] ||
    fail "the database is not at $release's migration head"
}

# The migration commits and API N+1 never becomes healthy, so the update ends
# partial and the API stays down. The web app reports the failed update, and the
# host CLI reverts to N from the pre-update backup without the API.
case_unhealthy_after_migration() {
  step "Case: the new API image is unhealthy after its migration"
  install_release_one
  # The server command never answers the healthcheck; the helper's migration
  # passes its own command and still runs.
  EXTRA_api='CMD ["node", "-e", "setInterval(() => {}, 1e9)"]' make_release_with_migration \
    unhealthy-after-migration 'CREATE TABLE "update_smoke_reverted" ("id" integer PRIMARY KEY);'
  read -r release digest < <(check_release)

  # The CLI follows the update through the API, which stays down: it is
  # stopped once the update has its outcome.
  local apply
  update_apply after-migration "$release" "$digest" backup &
  apply=$!
  await_open_update_outcome partial 1500 "$apply"
  pkill -f -- "--receipt $work/receipt-after-migration" 2>/dev/null || true
  wait "$apply" 2>/dev/null || true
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
  logged revert-after-migration openmapx update revert --yes || fail "openmapx update revert failed"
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
  read -r release digest < <(check_release)
  update_apply definition-change "$release" "$digest" || fail "the update to $release failed"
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
  local deadline=$((SECONDS + 120)) body
  until body="$(admin_api GET /api/admin/system)" &&
    BODY="$body" node -e 'process.exit(JSON.parse(process.env.BODY).drift?.count === 0 ? 0 : 1)'; do
    ((SECONDS < deadline)) || fail "services drifted after the update: ${body:-no answer}"
    sleep 10
  done
  assert_launcher_update_status committed
}

# Prints the launcher from the ops-agent image the current generation names for
# the CLI, as an operator installs it, and runs `openmapx update status` through
# it: the CLI then runs in that image, not from the checkout. The newest update
# must have ended with the outcome. The launcher runs as the state's owner, so
# it is started with sudo when that is not this user.
assert_launcher_update_status() {
  local outcome="$1" image launcher="$work/openmapx-launcher" output runner=()
  step "Read the update status through the installed release's launcher"
  [[ "$(stat -c %u "$root/$infra/state")" == "$(id -u)" ]] || runner=(sudo -n)
  image="$(${runner[@]+"${runner[@]}"} cat "$root/$infra/state/ops-agent/configuration/current/cli-image")" ||
    fail "the current configuration generation names no CLI image"
  [[ "$image" =~ ^[^[:space:]@]+@sha256:[a-f0-9]{64}$ ]] ||
    fail "the current configuration generation names no release image for the CLI: $image"
  docker run --rm --entrypoint /sbin/tini "$image" -- node /app/apps/ops-agent/dist/cli.mjs \
    launcher print --image "$image" >"$launcher" || fail "$image printed no launcher"
  grep -qxF "BOOTSTRAP_IMAGE='$image'" "$launcher" || fail "the launcher $image printed does not bootstrap it"
  chmod 755 "$launcher"
  output="$(cd "$root" && ${runner[@]+"${runner[@]}"} env OPENMAPX_ROOT_DIR="$root" "$launcher" update status 2>&1)" ||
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
  read -r release digest < <(check_release)
  since="$(date +%s)"
  update_apply postgres-major "$release" "$digest" || fail "the update to $release failed"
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
# checkout's build, so the first real upgrade is rehearsed every night once a
# stable release exists.
case_real_previous_release() {
  step "Case: update from the published stable release"
  local stable="ghcr.io/openmapx/release-manifest:stable" container manifest_dir sequence inspect_error
  # Only a manifest the registry does not know is skipped; a rate limit, an
  # authentication or a network error fails the case.
  if ! inspect_error="$(docker manifest inspect "$stable" 2>&1 >/dev/null)"; then
    if grep -qiE "manifest unknown|no such manifest|not found" <<<"$inspect_error"; then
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
  stop_registry_forwarder
  reset_project
  configure_environment
  set_env OPENMAPX_RELEASE stable
  set_env OPENMAPX_RELEASE_MANIFEST_REPOSITORY ghcr.io/openmapx/release-manifest
  set_env NOTABLE_PLACES_REFRESH_CRON off
  logged release-stable openmapx compose release || fail "compose release of $stable failed"
  logged render-stable openmapx compose render || fail "compose render failed"
  logged start-stable openmapx services start postgis redis traefik api data-manager ||
    fail "services start failed"
  logged up-stable openmapx compose up || fail "compose up failed"
  assert_stack_healthy
  create_admin_session

  # This checkout's build, newer than the stable release, on the main channel
  # of the local registry.
  set_env OPENMAPX_RELEASE main
  set_env OPENMAPX_RELEASE_MANIFEST_REPOSITORY "$registry/release-manifest"
  release_counter=0
  release_sequence_base="$sequence"
  publish_release
  release_sequence_base=1000
  read -r release digest < <(check_release)
  update_apply real-previous "$release" "$digest" || fail "the update from $stable to $release failed"
  assert_stack_healthy
  assert_release_images "$release"
  assert_last_update_outcome committed
}

# Makes the installed extension one that no release with today's protocol can
# run: the recorded manifest of each of its services is rewritten to need
# platform 9.0, and the agent's record of the repository to that manifest's
# digest, as the owner of the agent's state. Both releases of this smoke are
# built from one source and provide the same protocol, so both retire the
# service. Release N's agent is stopped around the rewrite and started again so
# it sets the repository aside and drops the retired service from
# service-selection.json at start; otherwise N's update maintenance render
# would fail against the stale selection. This case therefore covers N+1's side
# (starting on a set-aside record with a container left running, completing an
# unblocked update, reconciling after the update, removing the container by id,
# and uninstalling while disabled), not the transition where N runs the service
# and N+1 cannot. A true transition needs two releases with different protocol
# numbers and is left for the first release that moves the protocol.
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
      const mode = fs.statSync(recordPath).mode & 0o777;
      fs.writeFileSync(`${recordPath}.update-smoke`, JSON.stringify(record), { mode });
      fs.renameSync(`${recordPath}.update-smoke`, recordPath);
    }
    if (rewritten === 0) throw Error(`no recorded service manifest of ${extension}`);
  ' "$agent" || fail "could not rewrite the recorded manifests of $extension_id"
  docker start "$agent" >/dev/null || fail "could not start the operations agent again"
  assert_stack_healthy
}

# An installed extension the new release cannot run does not stop the update:
# the release disables it, says so under attention and leaves its data, and it
# can be uninstalled with its data while it is disabled. The extension is the
# one UPDATE_SMOKE_INCOMPATIBLE_EXTENSION names: a catalogue id or the HTTPS
# URL of an extension.json with at least one service that has a named volume.
case_upgrade_with_incompatible_extension() {
  step "Case: update with an extension the new release cannot run"
  local release digest deadline item
  install_release_one
  install_case_extension "$UPDATE_SMOKE_INCOMPATIBLE_EXTENSION"
  item="extension-incompatible:$extension_id"
  retire_extension_services
  publish_release
  read -r release digest < <(check_release)
  update_apply incompatible "$release" "$digest" || fail "the update to $release failed"
  assert_stack_healthy
  [[ "$(image_id_of ops-agent)" == "$(expected_image_id ops-agent "$release")" ]] ||
    fail "the operations agent does not run $release"
  docker logs "$(agent_container)" 2>&1 | grep -F "is not loaded" >/dev/null ||
    fail "the operations agent of $release did not report the service it set aside"

  step "Wait for the release to disable the extension"
  # The API reconciles when it starts and every five minutes until one run completes.
  deadline=$((SECONDS + 600))
  until [[ "$(installed_extension_field "$extension_id" enabled)" == false &&
    "$(installed_extension_field "$extension_id" disabledReason)" == '"incompatible"' ]] &&
    attention_has "$item" && [[ -z "$(service_containers "${extension_services[0]}")" ]]; do
    ((SECONDS < deadline)) ||
      fail "$extension_id was not disabled as incompatible within ten minutes"
    sleep 10
  done
  assert_services_removed "${extension_services[@]}"
  assert_extension_volumes_kept

  step "Uninstall the disabled extension with its data"
  extension_job extensions remove "$extension_id" --remove-data --yes
  [[ "$(installed_extension_field "$extension_id" enabled)" == absent ]] ||
    fail "$extension_id is still installed"
  ! attention_has "$item" || fail "the attention item $item was not resolved"
  [[ -z "$(extension_volumes "$extension_id")" ]] || fail "a volume of $extension_id is left"
}

# Removes the registry, then runs the install smoke's cleanup with the
# original exit status.
diagnostics_dir="${UPDATE_SMOKE_DIAGNOSTICS_DIR:-}"

# Writes what explains a failed case into $diagnostics_dir, before the install
# smoke's cleanup removes the containers: the latest administrative jobs as the
# API reports them (status, error and result, and each unfinished job alone with
# its observation), the agent's operations and the states its operation route
# reports, the CLI receipts, every container's state, and the logs of the
# roles and of every configuration and release helper, including exited ones. Secrets and environment files are not copied;
# the session cookie is only read by curl.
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
  local receipt
  for receipt in "$work"/receipt-*; do
    if [[ -f "$receipt" ]]; then cp "$receipt" "$diagnostics_dir/" 2>/dev/null || true; fi
  done
  cp "$work"/*.log "$diagnostics_dir/" 2>/dev/null || true
  # The open or last update as the host CLI reads it, without the API.
  if [[ -f "$env_file" ]]; then
    timeout 60 pnpm --silent openmapx update status >"$diagnostics_dir/update-status.txt" 2>&1 || true
  fi
  docker ps --all --format 'table {{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}' \
    >"$diagnostics_dir/containers.txt" 2>&1 || true
  local agent reference
  agent="$(agent_container)"
  if [[ -n "$agent" ]] && ((release_counter > 0)); then
    # Whether the agent's own Docker CLI reads the newest release's image, as
    # an update's download does. A self-update replaces the agent, and the new
    # one has no certificate or forwarder until the next update.
    reference="$registry/ops-agent:update-smoke-r$release_counter"
    {
      echo "registry from the agent ($reference):"
      docker exec "$agent" timeout 20 docker manifest inspect "$reference" 2>&1 | head -3 ||
        echo "docker exec failed"
    } >>"$diagnostics_dir/summary.txt" 2>&1
  fi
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
    docker ps --all --quiet --filter "name=openmapx-configuration-handoff-"
    docker ps --all --quiet --filter "name=openmapx-release-helper-"
  )
}

update_exit() {
  local status=$?
  if ((status != 0)); then dump_diagnostics || true; fi
  stop_registry_forwarder
  stop_loopback_registry
  docker rm --force "$registry_name" >/dev/null 2>&1 || true
  (exit "$status")
  on_exit
}

update_main() {
  step "Check preconditions"
  local tool
  for tool in docker node openssl pnpm curl awk git pkill readlink; do
    command -v "$tool" >/dev/null || fail "$tool is required"
  done
  docker info >/dev/null 2>&1 || fail "the Docker daemon is not reachable"
  [[ ! -e "$env_file" ]] || fail "$env_file already exists; this check only runs on a fresh checkout"
  [[ -z "$(project_containers)" ]] || fail "the compose project '$project' already has containers"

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
