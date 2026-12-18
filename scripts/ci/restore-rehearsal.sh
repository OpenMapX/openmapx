#!/usr/bin/env bash
# Rehearses the disaster recovery of the backup guide on real Docker: an
# installation is backed up to an S3 server, destroyed with its images, and
# rebuilt on a fresh instance directory from its off-host copies.
#
#   scripts/ci/restore-rehearsal.sh
#
#   1. Release R1 is built from this checkout and published to the update
#      smoke's local registry, then installed through R1's launcher, without a
#      checkout, into /srv/omx-old as the user omxold (uid 2001), so the
#      restored host's user differs. MinIO serves as the S3 target, with a
#      lifecycle rule for the target's prefix, and a post-quantum hybrid age
#      key is generated with the stock age-keygen.
#   2. Two users with saved places, a secret setting, the target's
#      credentials in the vault, the host age limit and export key,
#      and the catalogue extension RESTORE_REHEARSAL_EXTENSION, which requests
#      the database role RESTORE_REHEARSAL_EXTENSION_ROLE owning the schema
#      RESTORE_REHEARSAL_EXTENSION_SCHEMA. A marker table is written in that
#      schema as that role, and a marker file into Traefik's certificate
#      volume, which backups hold as a tar archive. The instance also has
#      a feed edit, paired catalogue pins, a search table and a nearby places preference.
#   3. Multipart uploads against MinIO through the API's client and the S3
#      target (restore-rehearsal-s3.ts); then two launchers compete to take
#      scheduled backup S, followed by its encrypted copy and the host's weekly
#      restore test against the real PostGIS image.
#   4. User B is erased, then the host takes the manual backup M and the
#      instance copies it, so M's erasure journal holds the erasure S does not.
#   5. Release R2 (R1 with one more label) is published and its launcher
#      printed. The old instance, its directory and every image it ran are
#      removed, except the image R2's launcher runs; image pulls are logged
#      from then on.
#   6. `openmapx init --no-env` with R2's launcher in /srv/omx-new; S's and
#      M's copies are fetched from MinIO, S is decrypted with the stock age CLI
#      and its components checked against its manifest, and both are imported.
#   7. `restore-instance S` through R2's launcher, which re-runs itself in R1,
#      is stopped right after the database swap: the replay marker is set, the
#      API and data-manager refuse to start, and the lease is still held. The
#      resumed run takes the lease over and keeps the selected catalogue.
#   8. The restored instance is checked: sign-ins and sessions, saved places,
#      the erased user, the secrets, the host backup policy, the rewritten
#      user and groups, the extension's role and data, the volume's marker
#      file, the images pulled back, the checks restore-instance recorded
#      (no failing service check), the stack's health and the attention item.
#      The feed and nearby places preference survive. The search table does not.
#   9. The restored host's launcher exports S. The stock age CLI decrypts
#      the export for comparison with the manifest in the local store.
#
# The script reuses scripts/ci/install-smoke.sh and scripts/ci/update-smoke.sh
# (sourced) and is as destructive: it removes the compose project "openmapx",
# the registry and MinIO containers, /srv/omx-old and /srv/omx-new, the images
# the old instance ran and the user omxold. Run it only on a throwaway Linux
# host with Docker Engine and password-less sudo, never beside a deployment.
#
# INSTALL_SMOKE_SKIP_BUILD=1 reuses images already tagged as the manifests name
# them. UPDATE_SMOKE_DIAGNOSTICS_DIR receives the diagnostics of a failed run.
# RESTORE_REHEARSAL_COMMAND_TIMEOUT bounds each launcher and CLI command, in
# seconds (default 1800).
# RESTORE_REHEARSAL_EVENTS_PID_FILE, when set, receives the process id of the
# image event log, so a caller can stop it after a killed run.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/ci/update-smoke.sh
source "$root/scripts/ci/update-smoke.sh"

old_user="omxold"
old_uid=2001
old_dir="/srv/omx-old"
new_dir="/srv/omx-new"
old_launcher="/usr/local/bin/openmapx-rehearsal-r1"
new_launcher="/usr/local/bin/openmapx-rehearsal-r2"
# MinIO Inc. no longer publishes community images. These are Pigsty's
# community fork and build of MinIO (pgsty/minio and pgsty/mc on Docker Hub,
# source github.com/pgsty/minio), not MinIO Inc.'s, pinned by index digest; the
# job holds no secrets and MinIO only throwaway credentials and data.
minio_image="pgsty/minio:RELEASE.2026-08-04T00-00-00Z@sha256:b6bfe7239bfc83fb90d31612d9704d86039dd714f7904b3f1ad68f211e602372"
mc_image="pgsty/mc:RELEASE.2026-08-04T00-00-00Z@sha256:b57234d21057175b6c3358509733128e35da330094aaacf37bf33348b11d1f92"
minio_name="openmapx-restore-rehearsal-minio"
minio_port=19000
minio_user="rehearsal"
minio_secret=""
minio_endpoint=""
bucket="omx-rehearsal"
target_prefix="rehearsal/"
retention_days=14
# The catalogue extension with a database role, its role and the schema the
# role owns, as the workflow names them; the platform's code names none of them.
rehearsal_extension="${RESTORE_REHEARSAL_EXTENSION:-}"
extension_role="${RESTORE_REHEARSAL_EXTENSION_ROLE:-}"
extension_schema="${RESTORE_REHEARSAL_EXTENSION_SCHEMA:-}"
admin_email="restore-rehearsal@openmapx.org"
user_a_email="rehearsal-a@openmapx.org"
user_b_email="rehearsal-b@openmapx.org"
user_a_password=""
user_b_password=""
# RESTORE_REPLAY_PENDING_MESSAGE, which every release prints.
replay_pending_message="This database was restored and the erasure journal has not been replayed. Run \`openmapx backup replay-erasures\`."

# The instance the openmapx function drives: its directory, its launcher and
# the account the launcher runs as (empty for this user).
instance_dir=""
instance_launcher=""
instance_runner=()

age_identity=""
age_recipient=""
r1_digest=""
backup_origin=""
scheduled_time=""
scheduled_backup=""
manual_backup=""
marker=""
volume_marker=""
old_catalog_commit=""
smtp_password=""
admin_header=""
pull_events_pid=""
removed_images=""
# The longest one launcher or CLI command may take, in seconds. A stalled
# command is ended, so the script fails itself and its trap still writes the
# diagnostics, which the step's timeout would not leave it time for.
command_timeout="${RESTORE_REHEARSAL_COMMAND_TIMEOUT:-1800}"

# Every instance command runs through the selected instance's launcher in its
# directory, as an operator runs it. The functions of the smoke scripts call
# this one.
openmapx() {
  [[ -n "$instance_dir" ]] || fail "no instance is selected"
  (cd "$instance_dir" &&
    timeout --kill-after=60 "$command_timeout" \
      ${instance_runner[@]+"${instance_runner[@]}"} "$instance_launcher" "$@")
}

# Only API commands use the runner's session file. Extension preview and
# installation run through the selected instance's launcher above.
admin_cli() {
  NODE_TLS_REJECT_UNAUTHORIZED=0 timeout --kill-after=60 "$command_timeout" \
    pnpm --silent openmapx "$@" --session-file "$cookie_file" --api-origin https://localhost
}

# The running container of a service of the project, if any.
running_service_container() {
  docker ps --quiet --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1" --filter status=running | head -1
}

select_old_instance() {
  instance_dir="$old_dir"
  instance_launcher="$old_launcher"
  instance_runner=(sudo -n -u "$old_user" -H)
}

select_new_instance() {
  instance_dir="$new_dir"
  instance_launcher="$new_launcher"
  instance_runner=()
}

# Calls the API and prints the HTTP status (000 without an answer); the body is
# in $work/response.json. The session travels as a header file, the body on
# stdin, so neither shows in the process list:
#   api <cookie header file, or -> <METHOD> <path> [<json body>]
api() {
  local header="$1" method="$2" path="$3" args=()
  if (($# > 3)); then
    args+=(--header "content-type: application/json" --data-binary @-)
  fi
  if [[ "$method" != GET ]]; then
    args+=(--header "idempotency-key: rehearsal-$(openssl rand -hex 16)")
  fi
  if [[ "$header" != - ]]; then
    args+=(--header "@$header")
  fi
  curl --silent --insecure --max-time 60 --request "$method" --header "origin: https://localhost" \
    --output "$work/response.json" --write-out '%{http_code}' \
    "${args[@]}" "https://localhost$path" <<<"${4-}" || true
}

# The error code and message of the last answer, never the rest of its body.
api_error() {
  node -e '
    try {
      const body = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      console.log([body.code, body.error, body.message].filter((part) => typeof part === "string").join(": ").slice(0, 300));
    } catch {
      console.log("no JSON answer");
    }
  ' "$work/response.json"
}

# Like api, but fails unless the answer is a success.
api_ok() {
  local status
  status="$(api "$@")"
  [[ "$status" == 2?? ]] || fail "$2 $3 answered HTTP $status ($(api_error))"
}

# Prints a value of the last answer: a JavaScript expression of its body j.
# Fails when the value is null or undefined.
json_get() {
  # shellcheck disable=SC2016 # JavaScript template literals, not shell expansions.
  node -e '
    const j = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const value = new Function("j", `return (${process.argv[2]});`)(j);
    if (value === undefined || value === null) process.exit(1);
    console.log(typeof value === "string" ? value : JSON.stringify(value));
  ' "$work/response.json" "$1"
}

# Writes the administrator's session, as sign_in_admin left it, as a header file.
refresh_admin_header() {
  admin_header="$work/admin.cookie-header"
  (umask 077 && { printf 'cookie: ' && cat "$cookie_file"; } >"$admin_header")
}

# Signs a user in and writes the session cookie as a header file. Returns
# non-zero when the API refuses the sign-in.
#   sign_in_user <email> <password> <header file>
sign_in_user() {
  local jar="$work/sign-in.jar" status
  rm -f "$jar"
  status="$(curl --silent --insecure --max-time 30 --cookie-jar "$jar" \
    --header "content-type: application/json" --header "origin: https://localhost" \
    --output /dev/null --write-out '%{http_code}' --data-binary @- \
    https://localhost/api/auth/sign-in/email <<<"{\"email\":\"$1\",\"password\":\"$2\"}")" || true
  [[ "$status" == 200 ]] || return 1
  (umask 077 && awk '$6 ~ /better-auth\.session_token$/ { print "cookie: " $6 "=" $7 }' "$jar" >"$3")
  rm -f "$jar"
  [[ -s "$3" ]]
}

# Signs a user up, verifies the address as an operator does and signs it in.
#   create_user <email> <password> <name> <header file>
create_user() {
  local status
  status="$(api - POST /api/auth/sign-up/email "{\"email\":\"$1\",\"password\":\"$2\",\"name\":\"$3\"}")"
  [[ "$status" == 200 ]] || fail "the sign-up of $1 answered HTTP $status ($(api_error))"
  openmapx users verify "$1" >/dev/null || fail "users verify $1 failed"
  sign_in_user "$1" "$2" "$4" || fail "$1 could not sign in"
}

# Saves one place in a new list of the user.
#   save_place <header file> <list name> <place name> <lat> <lng>
save_place() {
  local list
  api_ok "$1" POST /api/saved/lists "{\"name\":\"$2\"}"
  list="$(json_get 'j.id')" || fail "creating the list $2 returned no id"
  api_ok "$1" POST "/api/saved/lists/$list/places" "{\"name\":\"$3\",\"lat\":$4,\"lng\":$5}"
}

# Runs SQL from stdin in the platform database as the superuser, quietly.
platform_sql() {
  local postgis
  postgis="$(running_service_container postgis)"
  [[ -n "$postgis" ]] || fail "no postgis container is running"
  docker exec -i "$postgis" psql -U postgres -d openmapx -h /var/run/postgresql \
    -v ON_ERROR_STOP=1 --no-psqlrc --quiet --tuples-only --no-align
}

# The id of the newest application job of a type, optionally for one backup
# name or one schedule slot, once one exists:
#   wait_for_new_job <type> <backup name or ""> <timeout seconds> [<slot>]
wait_for_new_job() {
  local type="$1" name="$2" deadline=$((SECONDS + $3)) slot="${4-}" id status next_status=0
  while true; do
    # This host has no minute timer. The five-minute copy task needs a
    # snapshot less than three minutes old, including after a long backup.
    if [[ "$type" == backup.copy.run ]] && ((SECONDS >= next_status)); then
      logged copy-status openmapx services recover-due >&2 || fail "could not publish backup status"
      next_status=$((SECONDS + 60))
    fi
    status="$(api "$admin_header" GET "/api/admin/jobs?limit=100")"
    if [[ "$status" == 200 ]] && id="$(TYPE="$type" NAME="$name" SLOT="$slot" node -e '
      const { jobs } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      const found = jobs
        .filter((job) => job.type === process.env.TYPE)
        .filter((job) => !process.env.NAME || job.payload?.name === process.env.NAME)
        .filter((job) => !process.env.SLOT || job.payload?.slot === process.env.SLOT)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (!found) process.exit(1);
      console.log(found.id);
    ' "$work/response.json")"; then
      echo "$id"
      return 0
    fi
    ((SECONDS < deadline)) || fail "no $type job${name:+ for $name}${slot:+ for the slot $slot} appeared within $3 seconds"
    sleep 10
  done
}

# A value of an application job's result, after the job ended.
#   job_result <job id> <expression of the result r>
job_result() {
  api_ok "$admin_header" GET "/api/admin/jobs/$1?source=application"
  json_get "((r) => $2)(j.result ?? {})"
}

# The image of a service in a published release's manifest.
release_image() {
  node -e '
    const manifest = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const image = manifest.images[process.argv[2]];
    if (typeof image !== "string") process.exit(1);
    console.log(image);
  ' "$work/manifest-$1/release-manifest.json" "$2"
}

# Installs the launcher a CLI image prints for itself, as an operator
# installs a release's launcher asset.
#   install_launcher <CLI image by digest> <path>
install_launcher() {
  local image="$1" launcher="$work/launcher"
  docker run --rm --entrypoint /sbin/tini "$image" -- node /app/packages/cli/dist/cli.mjs \
    launcher print --image "$image" >"$launcher" || fail "$image printed no launcher"
  grep -qxF "BOOTSTRAP_IMAGE='$image'" "$launcher" || fail "the launcher $image printed does not bootstrap it"
  sudo -n install -m 0755 "$launcher" "$2"
  rm -f "$launcher"
}

# Runs the MinIO client against the rehearsal's server with a host directory
# at /work. The credentials reach it in its environment.
#   mc_run <host directory> <mc arguments>...
mc_run() {
  local mount="$1"
  shift
  MC_HOST_local="http://$minio_user:$minio_secret@127.0.0.1:$minio_port" \
    timeout --kill-after=30 600 docker run --rm -i --network host --user "$(id -u):$(id -g)" \
    --env MC_HOST_local --env HOME=/tmp --env MC_CONFIG_DIR=/tmp/.mc \
    --volume "$mount:/work" "$mc_image" "$@"
}

# Applies the settings of the old instance's .env through this user's copy;
# the file stays owned by omxold with mode 0600.
#   edit_old_env <function setting the values> [args...]
edit_old_env() {
  local copy="$work/old.env" original="$old_dir/infra/docker/.env" saved="$env_file"
  sudo -n install -m 0600 -o "$(id -u)" -g "$(id -g)" "$original" "$copy" || fail "could not read $original"
  env_file="$copy"
  "$@"
  env_file="$saved"
  sudo -n install -m 0600 -o "$old_user" -g "$old_user" "$copy" "$original"
  rm -f "$copy"
}

old_environment() {
  set_env DOMAIN localhost
  set_env ACME_EMAIL restore-rehearsal@openmapx.org
  set_env_secret POSTGRES_PASSWORD
  set_env_secret BETTER_AUTH_SECRET
  set_env NOTABLE_PLACES_REFRESH_CRON off
  set_env OPENMAPX_RELEASE main
  set_env OPENMAPX_RELEASE_MANIFEST_REPOSITORY "$registry/release-manifest"
  # The first slot must predate setup so a scheduled run cannot race the seed.
  set_env BACKUPS_SCHEDULE_TIME "$(date -u -d '-1 hour' +%H:%M)"
}

# A dedicated path exercises real basic auth without blocking the other probes.
# The static override attaches a header to the HTTPS entry point. The dynamic
# file owns the middleware, credentials and route. Neither works on its own.
seed_proxy_rules() {
  local overrides="$old_dir/infra/docker/overrides" config hash
  config="$overrides/services/traefik/config"
  awk '{ print } /^        - hsts@file$/ {print "        - rehearsal-marker@file"}' \
    "$root/services/traefik/config/traefik.yml" >"$work/traefik.yml"
  hash="$(openssl passwd -apr1 rehearsal-only)"
  cat >"$work/rehearsal.yml" <<YAML
http:
  routers:
    rehearsal-check:
      rule: "Path(\`/openmapx-recovery-check\`)"
      entryPoints: [websecure]
      priority: 9999
      service: noop@internal
      middlewares: [rehearsal-auth, rehearsal-redirect]
      tls: {}
  middlewares:
    rehearsal-auth:
      basicAuth:
        users: ['probe:$hash']
    rehearsal-redirect:
      redirectRegex:
        regex: '^https://.+'
        replacement: 'https://localhost/recovery-allowed'
    rehearsal-marker:
      headers:
        customResponseHeaders:
          X-Recovery-Rule: restored
YAML
  sudo -n install -d -m 0700 -o "$old_user" -g "$old_user" \
    "$overrides/services" "$overrides/services/traefik" "$config" "$config/dynamic"
  sudo -n install -m 0600 -o "$old_user" -g "$old_user" "$work/traefik.yml" "$config/"
  sudo -n install -m 0600 -o "$old_user" -g "$old_user" "$work/rehearsal.yml" "$config/dynamic/"
}

assert_proxy_access() {
  local status url="https://localhost/openmapx-recovery-check"
  local -a args=(--silent --insecure --max-time 10 --output /dev/null --write-out '%{http_code}')
  status="$(curl "${args[@]}" --retry 4 --retry-connrefused --retry-max-time 15 "$url")" ||
    fail "could not probe the private route"
  [[ "$status" == 401 ]] || fail "unauthenticated proxy probe returned HTTP $status"
  status="$(curl "${args[@]}" --user probe:rehearsal-only --dump-header "$work/probe.headers" "$url")" ||
    fail "could not authenticate to the private route"
  [[ "$status" == 302 ]] || fail "authenticated proxy probe returned HTTP $status"
  grep -Eiq '^X-Recovery-Rule: restored[[:space:]]*$' "$work/probe.headers" ||
    fail "the HTTPS entry point is missing the operator middleware"
}

assert_proxy_rules() {
  local uid="$1" path file
  step "Check private proxy files, the authentication challenge and the authorized redirect"
  for path in traefik.yml dynamic/rehearsal.yml; do
    file="$instance_dir/infra/docker/overrides/services/traefik/config/$path"
    [[ "$(sudo -n stat -c '%u:%a:%h' "$file")" == "$uid:600:1" ]] ||
      fail "the proxy override $path is not private to this host's operator"
    sudo -n cmp "$work/${path##*/}" "$file" || fail "the proxy override $path differs"
  done
  assert_proxy_access
  echo "Verified HTTP 401 without credentials and authenticated redirect with the operator header"
}

# Data Manager selects the catalogues its release ships at its first start.
# Keep the expected selection, the checkout's, outside both instances.
seed_operator_inputs() {
  local dir="$old_dir/infra/docker"
  (cd "$root/scripts" && node --import tsx -e '
    const { readFileSync } = require("node:fs");
    const { createCatalogPinSet, decodeLegacyPin, transitousPinSchema, gbfsPinSchema } = require("@openmapx/core/catalog-pins");
    const pair = createCatalogPinSet(
      decodeLegacyPin(readFileSync("../infra/docker/transitous.lock.json"), transitousPinSchema),
      decodeLegacyPin(readFileSync("../infra/docker/gbfs-catalog.lock.json"), gbfsPinSchema),
    );
    console.log(JSON.stringify(pair));
  ') >"$work/expected-pair.json" || fail "could not validate the checkout catalogue locks"

  cat >"$work/feeds-overlay.json" <<'JSON'
{"version":1,"sources":[{"spec":"gbfs","type":"url","region":"de","name":"rehearsal","url":"https://rehearsal.invalid/gbfs.json"}],"patches":[],"quarantine":[]}
JSON
  sudo -n install -d -m 0700 -o "$old_user" -g "$old_user" "$dir/data/overrides"
  sudo -n install -m 0600 -o "$old_user" -g "$old_user" "$work/feeds-overlay.json" "$dir/data/overrides/"
}

# Read through Data Manager as its configured user. It sees data at /data and
# the catalogue store at /var/lib/openmapx/catalog-pins.
assert_operator_inputs() {
  local uid="$1" manager selection
  manager="$(running_service_container data-manager)"
  [[ -n "$manager" ]] || fail "the catalogue or feed reader is not running"
  docker exec "$manager" cat /data/overrides/feeds-overlay.json | cmp - "$work/feeds-overlay.json" ||
    fail "Data Manager cannot read the original feed overlay"
  # shellcheck disable=SC2016 # JavaScript template literals, not shell expansions.
  selection="$(docker exec -i "$manager" node -e '
    const fs = require("node:fs");
    const assert = require("node:assert/strict");
    const [uid, oldCommit] = process.argv.slice(1);
    assert.equal(process.getuid(), Number(uid));
    const expected = JSON.parse(fs.readFileSync(0));
    const pins = "/var/lib/openmapx/catalog-pins";
    const generation = `${pins}/generations/${expected.generationId}.json`;
    for (const path of ["/data/overrides", "/data/overrides/feeds-overlay.json", pins,
                        `${pins}/current.json`, `${pins}/generations`, generation]) {
      const stat = fs.lstatSync(path);
      assert.equal(stat.uid, Number(uid), path);
      assert(stat.isDirectory() || (stat.isFile() && stat.nlink === 1), path);
      assert.equal(stat.mode & 0o777, stat.isDirectory() ? 0o700 : 0o600, path);
    }
    const pointer = JSON.parse(fs.readFileSync(`${pins}/current.json`));
    assert.deepEqual(Object.keys(pointer).sort(), ["commitId", "committedAt", "generationId", "version"]);
    assert.equal(pointer.generationId, expected.generationId);
    assert.deepEqual(JSON.parse(fs.readFileSync(generation)), expected);
    assert.match(pointer.commitId, /^[0-9a-f-]{36}$/);
    assert.notEqual(pointer.commitId, oldCommit);
    console.log(pointer.commitId);
  ' "$uid" "$old_catalog_commit" <"$work/expected-pair.json")" ||
    fail "the managed catalogue selection or its owner is wrong"
  if [[ "$instance_dir" == "$old_dir" ]]; then
    old_catalog_commit="$selection"
  else
    cmp "$work/interrupted-pointer.json" "$new_dir/infra/docker/catalog-pins/current.json" ||
      fail "the resumed restore replaced the catalogue pointer"
  fi
}

# Check with the normal reader as the new owner before starting the API and
# Data Manager. A later startup must not repair or replace the selection.
record_interrupted_inputs() {
  cmp "$work/feeds-overlay.json" "$new_dir/infra/docker/data/overrides/feeds-overlay.json" ||
    fail "the feed overlay was not restored by the database swap"
  (cd "$root/scripts" && node --import tsx -e '
    const { readFileSync } = require("node:fs");
    const { readCatalogPinSet } = require("@openmapx/core/catalog-pins");
    const expected = JSON.parse(readFileSync(process.argv[2]));
    require("node:assert/strict").deepEqual(readCatalogPinSet(process.argv[1]), expected);
  ' "$new_dir" "$work/expected-pair.json") || fail "the catalogue pair was not selected by the database swap"
  cp "$new_dir/infra/docker/catalog-pins/current.json" "$work/interrupted-pointer.json"
}

rehearsal_install_old_instance() {
  step "Create the user $old_user and its instance directory"
  sudo -n useradd -u 2001 -G docker --no-create-home --shell /usr/sbin/nologin "$old_user"
  [[ "$(id -u "$old_user")" == "$old_uid" ]] || fail "$old_user does not have uid $old_uid"
  sudo -n install -d -o "$old_user" -g "$old_user" -m 0755 "$old_dir"

  release_counter=0
  publish_release
  install_launcher "$(release_image update-smoke-r1 cli)" "$old_launcher"
  select_old_instance

  step "Install release R1 through its launcher"
  logged init-old openmapx init . || fail "openmapx init failed"
  seed_operator_inputs
  seed_proxy_rules
  edit_old_env old_environment
  logged release openmapx compose release || fail "compose release failed"
  local checked
  checked="$(check_release)"
  r1_digest="${checked#* }"
  [[ "$r1_digest" =~ ^[a-f0-9]{64}$ ]] || fail "R1 has no manifest digest: $checked"
  logged render openmapx compose render || fail "compose render failed"
  # Data Manager's first start selects the release's catalogues.
  logged up openmapx compose up || fail "compose up failed"
  assert_stack_healthy
  [[ "$(image_id_of api)" == "$(expected_image_id api update-smoke-r1)" ]] ||
    fail "the API does not run R1"
  [[ "$(sudo -n stat -c %u "$old_dir/infra/docker/state")" == "$old_uid" ]] ||
    fail "the old instance's state is not owned by $old_user"
  assert_proxy_rules "$old_uid"
  step "Check the feed and managed catalogue before backup"
  assert_operator_inputs "$old_uid"
  backup_origin="$(read_backup_origin)" || fail "could not read the backup schedule origin"
  [[ -n "$backup_origin" ]] || fail "missing backup schedule origin before the first account"
  create_admin_session
  refresh_admin_header
}

rehearsal_start_minio() {
  step "Start MinIO with a lifecycle rule and generate the age key"
  read -r minio_secret < <(openssl rand -hex 24) || fail "could not generate the MinIO secret"
  [[ -z "${GITHUB_ACTIONS:-}" ]] || echo "::add-mask::$minio_secret"
  docker rm --force "$minio_name" >/dev/null 2>&1 || true
  # On the host's network: the API reaches it at the address of the default
  # bridge's gateway, which is private, through the target's configured endpoint.
  MINIO_ROOT_USER="$minio_user" MINIO_ROOT_PASSWORD="$minio_secret" \
    docker run --detach --name "$minio_name" --network host \
    --env MINIO_ROOT_USER --env MINIO_ROOT_PASSWORD \
    "$minio_image" server /data --address ":$minio_port" --console-address ":$((minio_port + 1))" >/dev/null ||
    fail "could not start MinIO"
  local deadline=$((SECONDS + 120)) gateway
  until curl --fail --silent --max-time 5 "http://127.0.0.1:$minio_port/minio/health/live" >/dev/null; do
    ((SECONDS < deadline)) || fail "MinIO did not answer"
    sleep 2
  done
  gateway="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')" ||
    fail "the default bridge has no gateway"
  [[ "$gateway" =~ ^[0-9.]+$ ]] || fail "the default bridge's gateway is not an IPv4 address: $gateway"
  minio_endpoint="http://$gateway:$minio_port"

  mc_run "$work" mb "local/$bucket" >/dev/null || fail "could not create the bucket"
  # The bucket is not versioned, so no noncurrent-version rule is needed. The
  # expiry covers the host age limit plus the day the target allows.
  local expiry="\"ID\":\"openmapx-rehearsal\",\"Status\":\"Enabled\",\"Filter\":{\"Prefix\":\"$target_prefix\"},\"Expiration\":{\"Days\":$((retention_days + 1))}"
  printf '{"Rules":[{%s,"AbortIncompleteMultipartUpload":{"DaysAfterInitiation":1}}]}\n' "$expiry" \
    >"$work/lifecycle.json"
  if ! mc_run "$work" ilm import "local/$bucket" <"$work/lifecycle.json"; then
    # MinIO ends unfinished uploads itself after a day; the expiry is what the target checks.
    echo "::warning title=restore-rehearsal::MinIO refused the incomplete-upload rule; keeping the expiry alone"
    printf '{"Rules":[{%s}]}\n' "$expiry" >"$work/lifecycle.json"
    mc_run "$work" ilm import "local/$bucket" <"$work/lifecycle.json" ||
      fail "MinIO refused the lifecycle rule"
  fi
  mc_run "$work" ilm rule ls "local/$bucket" || fail "MinIO lists no lifecycle rule"

  age_identity="$work/age-identity.txt"
  age-keygen -pq -o "$age_identity" 2>/dev/null || fail "age-keygen could not generate a key"
  age_recipient="$(age-keygen -y "$age_identity")" || fail "the age key has no recipient"
  [[ "$age_recipient" == age1pq1* ]] || fail "age-keygen did not generate a hybrid key: ${age_recipient:0:12}"
}

# The scheduled backup copies to the target: configured, its credentials in
# the vault, enabled, and listing.
rehearsal_configure_target() {
  step "Configure the S3 target"
  local key value revision
  api_ok "$admin_header" PATCH /api/admin/integrations/backup-target-s3/config \
    "{\"endpoint\":\"$minio_endpoint\",\"region\":\"us-east-1\",\"bucket\":\"$bucket\",\"prefix\":\"$target_prefix\",\"pathStyle\":true,\"providerName\":\"MinIO rehearsal\"}"
  for key in accessKeyId secretAccessKey; do
    value="$minio_user"
    [[ "$key" == accessKeyId ]] || value="$minio_secret"
    api_ok "$admin_header" GET /api/admin/credentials/backup-target-s3
    revision="$(json_get 'j.configurationRevision')" || fail "the target's credentials have no revision"
    api_ok "$admin_header" PUT "/api/admin/credentials/backup-target-s3/$key" \
      "{\"expectedRevision\":\"$revision\",\"value\":\"$value\"}"
  done
  api_ok "$admin_header" POST /api/admin/integrations/backup-target-s3/enable '{}'
  wait_for_target_listing
}

# Waits until the backups page lists the target; prints its copies' names.
wait_for_target_listing() {
  local deadline=$((SECONDS + 600)) state=""
  while true; do
    if [[ "$(api "$admin_header" GET /api/admin/services/backups)" == 200 ]]; then
      state="$(json_get 'j.target?.state ?? "none"')" || state="none"
      case "$state" in
        listed)
          json_get '(j.target.copies ?? []).map((copy) => copy.name).join(" ")' || true
          return 0
          ;;
        failed) fail "the target failed: $(json_get 'j.target.error ?? "no error"')" ;;
      esac
    fi
    ((SECONDS < deadline)) || fail "the target is not listed after ten minutes (state $state)"
    sleep 10
  done
}

set_backup_policy() {
  set_env RETENTION_BACKUP_DAYS "$retention_days"
  set_env BACKUP_RECIPIENTS "$age_recipient"
}

apply_backup_policy() {
  step "Change the backup age and export key on the host"
  edit_old_env set_backup_policy
  logged policy-up openmapx compose up || fail "could not apply the host backup policy"
  assert_stack_healthy
  assert_backup_policy
}

assert_backup_policy() {
  logged policy-status openmapx services recover-due || fail "could not publish backup status"
  api_ok "$admin_header" GET /api/admin/services/backups
  [[ "$(json_get 'j.retentionDays')" == "$retention_days" ]] ||
    fail "the applied backup age is not $retention_days days"
  api_ok "$admin_header" GET /api/admin/services/backups/status
  [[ "$(json_get 'j.encryption')" == on ]] || fail "the host has no usable backup recipient"
}

# The launcher runs as the old instance's owner and cannot see the runner's
# work directory. Remove the private inputs even if the installer exits early.
install_rehearsal_package() (
  local program output line key value index=0 seen=" "
  local pairs=("instanceId=rehearsal.example.org") args=()
  program="$work/acceptance/openmapx-acceptance.mjs"
  download_acceptance_program "$rehearsal_extension" "$program"
  output="$(node "$program" --settings)" || fail "the acceptance program printed no settings"
  while IFS= read -r line; do
    line="${line%$'\r'}"
    [[ -z "$line" ]] || pairs+=("$line")
  done <<<"$output"
  # A function-local variable can go out of scope before EXIT runs on failure.
  settings_dir="$(sudo -n -u "$old_user" mktemp -d "$old_dir/.rehearsal-settings.XXXXXXXX")"
  trap 'sudo -n -u "$old_user" rm -rf -- "$settings_dir"' EXIT
  for line in "${pairs[@]}"; do
    [[ "$line" == *=* && -n "${line%%=*}" ]] || fail "invalid extension setting (expected key=value)"
    key="${line%%=*}"
    value="${line#*=}"
    [[ "$seen" != *" $key "* ]] || continue
    seen+="$key "
    index=$((index + 1))
    # shellcheck disable=SC2016 # The old user's shell expands the file path.
    sudo -n -u "$old_user" sh -c 'umask 077 && cat >"$1"' sh "$settings_dir/$index" <<<"$value"
    args+=(--set-file "$key=$settings_dir/$index")
  done

  install_case_extension "$rehearsal_extension" "${args[@]}"
  [[ "$extension_id" == "$rehearsal_extension" ]] || fail "installed $extension_id, not $rehearsal_extension"
)

rehearsal_install_extension() {
  step "Collect the settings and install $rehearsal_extension"
  install_rehearsal_package

  step "Write a marker table as the extension's database role"
  local deadline=$((SECONDS + 600))
  until [[ "$(platform_sql <<<"SELECT count(*) FROM pg_catalog.pg_namespace WHERE nspname = '$extension_schema'")" == 1 ]]; do
    ((SECONDS < deadline)) || fail "the extension created no schema $extension_schema"
    sleep 10
  done
  read -r marker < <(openssl rand -hex 16) || fail "could not generate the marker"
  platform_sql <<SQL || fail "could not write the marker table as $extension_role"
SET ROLE $extension_role;
CREATE TABLE $extension_schema.rehearsal_marker (id integer PRIMARY KEY, note text NOT NULL);
INSERT INTO $extension_schema.rehearsal_marker (id, note) VALUES (1, '$marker'), (2, 'second row');
SQL
}

seed_search_marker() {
  local seeded
  seeded="$(platform_sql <<'SQL'
SET ROLE openmapx_data_manager;
CREATE SCHEMA IF NOT EXISTS osm_search;
CREATE TABLE osm_search.rehearsal_marker (id integer PRIMARY KEY);
INSERT INTO osm_search.rehearsal_marker VALUES (1);
INSERT INTO data_manager.ambient_places_setting (singleton, enabled) VALUES (1, true)
  ON CONFLICT (singleton) DO UPDATE SET enabled = EXCLUDED.enabled;
SELECT (SELECT count(*) FROM osm_search.rehearsal_marker), enabled
  FROM data_manager.ambient_places_setting WHERE singleton = 1;
SQL
  )" || fail "could not seed generated search data and the nearby places preference"
  [[ "$seeded" == '1|t' ]] || fail "the search marker or nearby places preference was not seeded"
}

assert_search_omitted() {
  local restored
  restored="$(platform_sql <<'SQL'
SELECT to_regclass('osm_search.rehearsal_marker') IS NULL, enabled
  FROM data_manager.ambient_places_setting WHERE singleton = 1;
SQL
  )" || fail "could not check restored search data and the nearby places preference"
  [[ "$restored" == 't|t' ]] || fail "generated search data survived or the nearby places preference was lost"
}

rehearsal_seed_data() {
  step "Seed generated search data and a durable nearby places preference"
  seed_search_marker
  step "Create the users, their saved places and the secrets"
  read -r user_a_password < <(openssl rand -hex 24) || fail "could not generate a password"
  read -r user_b_password < <(openssl rand -hex 24) || fail "could not generate a password"
  read -r smtp_password < <(openssl rand -hex 24) || fail "could not generate a password"
  create_user "$user_a_email" "$user_a_password" "Rehearsal A" "$work/user-a.cookie-header"
  create_user "$user_b_email" "$user_b_password" "Rehearsal B" "$work/user-b.cookie-header"
  save_place "$work/user-a.cookie-header" "Rehearsal A" "Aachen Cathedral" 50.7747 6.0839
  save_place "$work/user-b.cookie-header" "Rehearsal B" "Cologne Cathedral" 50.9413 6.9583
  api_ok "$admin_header" PATCH /api/admin/settings "{\"smtp.password\":\"$smtp_password\"}"
  assert_secret_setting
  apply_backup_policy
  rehearsal_configure_target
  rehearsal_install_extension
  rehearsal_write_volume_marker
}

# The volume a running service's container mounts at a path.
#   service_volume <service> <mount path>
service_volume() {
  local container volume
  container="$(running_service_container "$1")"
  [[ -n "$container" ]] || fail "no $1 container is running"
  volume="$(docker inspect --format "{{range .Mounts}}{{if eq .Destination \"$2\"}}{{.Name}}{{end}}{{end}}" "$container")"
  [[ -n "$volume" ]] || fail "$1 mounts no volume at $2"
  echo "$volume"
}

# Runs a shell command in a throwaway container with the volume at /v, from the
# image the stack's redis service runs, which is present and has a shell.
#   in_volume <volume> <shell command> [<argument>]
in_volume() {
  local image
  image="$(image_id_of redis)"
  [[ -n "$image" ]] || fail "no redis container is running"
  docker run --rm --network none --user 0:0 --volume "$1:/v" --entrypoint sh "$image" -c "$2" _ "${3-}"
}

# A marker file in Traefik's certificate volume, which instance backups hold
# as a tar archive.
rehearsal_write_volume_marker() {
  step "Write a marker file into Traefik's certificate volume"
  local volume
  volume="$(service_volume traefik /etc/traefik)"
  read -r volume_marker < <(openssl rand -hex 16) || fail "could not generate the volume marker"
  # shellcheck disable=SC2016 # The throwaway container's shell expands $1.
  in_volume "$volume" 'printf %s "$1" >/v/rehearsal-marker' "$volume_marker" ||
    fail "could not write the marker file into $volume"
}

# The secret setting is stored and opens with the secrets key.
assert_secret_setting() {
  api_ok "$admin_header" GET /api/admin/settings
  [[ "$(json_get '(j.groups.flatMap((group) => group.settings).find((s) => s.key === "smtp.password") ?? {}).source')" == database ]] ||
    fail "the secret setting smtp.password is not stored"
  [[ "$(json_get '(j.groups.flatMap((group) => group.settings).find((s) => s.key === "smtp.password") ?? {}).unreadable === true')" == false ]] ||
    fail "the secret setting smtp.password does not open with the secrets key"
}

rehearsal_multipart_check() {
  step "Upload in parts to MinIO through the API's client and the S3 target"
  REHEARSAL_S3_ENDPOINT="$minio_endpoint" REHEARSAL_S3_BUCKET="$bucket" \
    REHEARSAL_S3_PREFIX="$target_prefix" REHEARSAL_S3_ACCESS_KEY_ID="$minio_user" \
    REHEARSAL_S3_SECRET_ACCESS_KEY="$minio_secret" \
    timeout --kill-after=30 600 pnpm -C scripts exec tsx ci/restore-rehearsal-s3.ts ||
    fail "the multipart upload check failed"
}

read_backup_origin() {
  platform_sql <<<"SELECT extract(epoch FROM since) FROM public.attention_observation WHERE key = 'backup-schedule-origin'"
}

assert_backup_schedule() {
  local origin
  origin="$(read_backup_origin)" || fail "could not read the backup schedule origin"
  [[ -n "$origin" && "$origin" == "$backup_origin" ]] || fail "the backup schedule origin changed"
  api_ok "$admin_header" GET /api/admin/services/backups/status
  [[ "$(json_get 'j.scheduleTime')" == "$1" ]] || fail "the backup time $1 was not adopted"
  [[ "$(json_get 'j.scheduleEnabled === true && j.verifyWeekly === true')" == true ]] ||
    fail "expected daily backups with weekly tests"
}

apply_backup_schedule() {
  edit_old_env set_env BACKUPS_SCHEDULE_TIME "$1"
  logged schedule-up openmapx services start api || fail "could not apply the host backup schedule"
  assert_stack_healthy
  assert_backup_schedule "$1"
}

# Verify the installed files and inventory without printing private values.
extension_snapshot() {
  local state="$instance_dir/infra/docker/state" projection
  projection="$(platform_sql <<SQL
SELECT json_build_object(
  'transactionId', last_operation_id, 'version', installed_version,
  'integrations', (SELECT json_object_agg(id,last_transaction_id) FROM installed_integration),
  'repositories', (SELECT json_object_agg(hash,last_transaction_id) FROM service_repository)
) FROM installed_extension WHERE id='$rehearsal_extension' AND enabled;
SQL
  )" || return 1
  "${instance_runner[@]}" node - "$state" "$rehearsal_extension" "$projection" <<'JS'
const {readFileSync}=require("node:fs");
const {createHash}=require("node:crypto");
const [state,id,sql]=process.argv.slice(2);
const db=JSON.parse(sql);
const store=state+"/ops-agent";
const read=path=>JSON.parse(readFileSync(path,"utf8"));
const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
const {next,pending}=read(store+"/extensions/"+id+".json");
if(pending||next.state!=="enabled"||next.transactionId!==db.transactionId||
   next.manifest.version!==db.version||!next.settingsRef) throw Error("Inconsistent extension projection");
for(const kind of ["integrations","repositories"]) {
  const repo=kind==="repositories";
  for(const [key,pin] of Object.entries(next[kind])) {
    const child=read(store+(repo?"/community/.repository-":"/integrations/")+key+".json");
    const files=repo?child.manifests:child.files;
    if(child.pending||child.extensionId!==id||pin.transactionId!==db[kind]?.[key]||
       hash(JSON.stringify(files,["path","sha256"]))!==pin.digest) throw Error("Unverified child "+key);
    for(const file of files) {
      const filePath=store+(repo?"/community/":"/custom-integrations/")+key+"/"+file.path+(repo?"/service.json":"");
      if(hash(readFileSync(filePath))!==file.sha256)throw Error("Changed child file "+key);
    }
  }
}
console.log(hash(JSON.stringify(next)));
console.log(hash(readFileSync(state+"/extension-settings/"+id+"/"+next.settingsRef+".json")));
JS
}

# The slot comes from date -u below. No API worker should serve it, even if
# applying the schedule took longer than expected. Both launchers must exit
# cleanly and the one winner must leave its result visible in Admin.
run_scheduled_backup() {
  local epoch="$1" slot="$2" delay query count first second failed=0
  delay=$((epoch - $(date -u +%s)))
  if ((delay > 0)); then
    sleep "$delay"
  fi
  query="SELECT count(*) FROM public.admin_job WHERE type='backup.schedule.run' AND payload->>'slot'='$slot'"
  count="$(platform_sql <<<"$query")" || fail "could not check for a scheduled backup"
  [[ "$count" == 0 ]] || fail "scheduled backup started before the host command"

  logged daily-first openmapx backup run-due &
  first=$!
  logged daily-second openmapx backup run-due &
  second=$!
  wait "$first" || failed=1
  wait "$second" || failed=1
  ((failed == 0)) || fail "a scheduled backup launcher failed"
  count="$(platform_sql <<<"$query")" || fail "could not count scheduled backup jobs"
  [[ "$count" == 1 ]] || fail "expected one scheduled backup job after competing launches, found $count"
}

rehearsal_scheduled_backup() {
  extension_snapshot >"$work/extension-before" || fail "Could not verify the installed extension"
  step "Take the scheduled backup S and copy it"
  local slot_epoch slot job copy
  # The slot two minutes from now, with its date, which is tomorrow's when the
  # time passes midnight.
  slot_epoch=$((($(date -u +%s) + 120) / 60 * 60))
  scheduled_time="$(date -u -d "@$slot_epoch" +%H:%M)"
  slot="$(date -u -d "@$slot_epoch" +%Y-%m-%dT%H:%M:00.000Z)"
  apply_backup_schedule "$scheduled_time"
  run_scheduled_backup "$slot_epoch" "$slot"
  job="$(wait_for_new_job backup.schedule.run "" 900 "$slot")"
  wait_for_job "$job" 1800
  scheduled_backup="$(job_result "$job" 'r.backupId')" || fail "the scheduled backup has no name"
  echo "Scheduled backup: $scheduled_backup (slot $slot)"
  copy="$(wait_for_new_job backup.copy.run "$scheduled_backup" 900)"
  wait_for_job "$copy" 1800
  mc_run "$work" ls --json "local/$bucket/$target_prefix" >"$work/target-listing.json" ||
    fail "could not list the target"
  target_object "$work/target-listing.json" ".$scheduled_backup.omxbackup.age" >/dev/null

  step "Check the host's weekly restore test of S"
  # The winning launcher tests S unless the copy had already been queued. One
  # more check runs the test then, and changes nothing otherwise.
  logged weekly-test openmapx backup run-due || fail "the host check after the scheduled backup failed"
  openmapx backup list --json >"$work/response.json" || fail "could not list the backups on the host"
  [[ "$(BACKUP="$scheduled_backup" json_get '(j.backups.find((b) => b.name === process.env.BACKUP)?.checks?.restoreTest ?? {}).ok === true')" == true ]] ||
    fail "the restore test of $scheduled_backup did not pass"
}

rehearsal_manual_backup() {
  step "Erase user B"
  local count copy
  sign_in_user "$user_b_email" "$user_b_password" "$work/user-b.cookie-header" ||
    fail "user B could not sign in again"
  api_ok "$work/user-b.cookie-header" POST /api/auth/delete-user "{\"password\":\"$user_b_password\"}"
  count="$(platform_sql <<<"SELECT count(*) FROM public.\"user\" WHERE email = '$user_b_email'")"
  [[ "$count" == 0 ]] || fail "user B still exists after the erasure"

  step "Take the manual backup M on the host and wait for its off-host copy"
  manual_backup="rehearsal-manual"
  logged manual-backup openmapx backup create --name "$manual_backup" || fail "the manual backup failed"
  echo "Manual backup: $manual_backup"
  copy="$(wait_for_new_job backup.copy.run "$manual_backup" 900)"
  wait_for_job "$copy" 1800
}

rehearsal_destroy_old_instance() {
  step "Publish release R2 and install its launcher"
  publish_release
  local r2_image r2_id containers container id
  r2_image="$(release_image update-smoke-r2 cli)" || fail "R2 has no CLI image"
  install_launcher "$r2_image" "$new_launcher"
  r2_id="$(docker image inspect --format '{{.Id}}' "$r2_image")" || fail "R2's CLI image is missing"

  step "Record the images the old instance runs"
  # Include extension containers, but not services that are not running. The
  # ps image display can omit a digest, making a later lookup assume :latest.
  containers="$(docker ps --quiet --filter "label=com.docker.compose.project=$project" --filter status=running)" ||
    fail "the old instance's running containers cannot be listed"
  removed_images="$work/removed-images.txt"
  : >"$removed_images"
  while IFS= read -r container; do
    [[ -n "$container" ]] || continue
    id="$(docker inspect --format '{{.Image}}' "$container")" || fail "the container $container cannot be inspected"
    [[ "$id" != "$r2_id" ]] || continue
    grep -qF "$id " "$removed_images" && continue
    docker image inspect --format '{{.Id}} {{range .RepoDigests}}{{.}} {{end}}{{range .RepoTags}}{{.}} {{end}}' "$id" \
      >>"$removed_images" || fail "the image $id of container $container is missing"
  done <<<"$containers"
  [[ -s "$removed_images" ]] || fail "the old instance ran no images"

  # The launcher exits after each command, so no running service pins R1's CLI.
  local r1_image r1_id
  r1_image="$(release_image update-smoke-r1 cli)" || fail "R1 has no CLI image"
  r1_id="$(docker image inspect --format '{{.Id}}' "$r1_image")" || fail "R1's CLI image is missing"
  if [[ "$r1_id" != "$r2_id" ]] && ! grep -qF "$r1_id " "$removed_images"; then
    docker image inspect --format '{{.Id}} {{range .RepoDigests}}{{.}} {{end}}{{range .RepoTags}}{{.}} {{end}}' "$r1_id" \
      >>"$removed_images" || fail "cannot record R1's CLI image"
  fi

  step "Destroy the old instance"
  reset_compose_project
  sudo -n rm -rf -- "$old_dir"
  [[ -z "$(project_containers)" ]] || fail "containers of the old instance are left"

  step "Remove the old instance's images"
  local names name
  while read -r id names; do
    docker image rm --force "$id" >/dev/null 2>&1 && continue
    # An image a later build recorded as its parent keeps its id; without any
    # of its names the restore still has to pull it.
    for name in $names; do
      docker image rm --force "$name" >/dev/null 2>&1 || true
    done
    for name in $names; do
      ! docker image inspect "$name" >/dev/null 2>&1 || fail "could not remove the image $id ($name)"
    done
    echo "Removed the names of the image $id, which another image was built from"
  done <"$removed_images"
  cat "$removed_images"

  docker events --filter type=image --filter event=pull --format '{{.Actor.ID}}' >"$work/pulls.log" 2>&1 &
  pull_events_pid=$!
  if [[ -n "${RESTORE_REHEARSAL_EVENTS_PID_FILE:-}" ]]; then
    echo "$pull_events_pid" >"$RESTORE_REHEARSAL_EVENTS_PID_FILE"
  fi
}

# The name of the one object of the target's listing that ends in the suffix.
#   target_object <listing file> <suffix>
target_object() {
  SUFFIX="$2" node -e '
    const keys = require("node:fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line).key).filter((key) => typeof key === "string");
    const found = keys.filter((key) => key.endsWith(process.env.SUFFIX));
    if (found.length !== 1) process.exit(1);
    console.log(found[0]);
  ' "$1" || fail "the target holds no single object ending in $2"
}

rehearsal_fetch_and_import() {
  step "Create the new instance directory with R2's launcher"
  sudo -n install -d -o "$(id -u)" -g "$(id -g)" -m 0755 "$new_dir"
  select_new_instance
  logged init-new openmapx init . --no-env || fail "openmapx init --no-env failed"
  [[ ! -e "$new_dir/infra/docker/.env" ]] || fail "openmapx init --no-env wrote .env"

  step "Fetch the off-host copies of S and M"
  local import_dir="$new_dir/rehearsal-import" name object scheduled_payload manual_payload
  mkdir -m 0700 "$import_dir"
  install -m 0600 "$age_identity" "$import_dir/identity.txt"
  mc_run "$import_dir" ls --json "local/$bucket/$target_prefix" >"$work/target-listing.json" ||
    fail "could not list the target"
  local objects=()
  for name in "$scheduled_backup" "$manual_backup"; do
    object="$(target_object "$work/target-listing.json" ".$name.omxbackup.age")"
    objects+=("$object")
    object="$(target_object "$work/target-listing.json" ".$name.omxbackup.json")"
    objects+=("$object")
  done
  for object in "${objects[@]}"; do
    mc_run "$import_dir" cp --quiet "local/$bucket/$target_prefix$object" "/work/$object" >/dev/null ||
      fail "could not fetch $object"
  done
  scheduled_payload="$import_dir/${objects[0]}"
  manual_payload="$import_dir/${objects[2]}"

  step "Decrypt S with the stock age CLI and check its components"
  local decrypted="$work/decrypted"
  mkdir -m 0700 "$decrypted"
  age --decrypt --identity "$age_identity" "$scheduled_payload" | tar -x -C "$decrypted" -f - ||
    fail "the stock age CLI could not decrypt $scheduled_payload"
  # shellcheck disable=SC2016 # JavaScript template literals, not shell expansions.
  node -e '
    const { createHash } = require("node:crypto");
    const fs = require("node:fs");
    const path = require("node:path");
    const [directory, digest, name] = process.argv.slice(1);
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
    if (manifest.name !== name) throw new Error(`the manifest names ${manifest.name}, not ${name}`);
    if (manifest.release?.manifestDigest !== digest)
      throw new Error(`the backup was made by release ${manifest.release?.manifestDigest}, not R1`);
    const components = manifest.components ?? [];
    if (components.length === 0) throw new Error("the manifest lists no components");
    for (const component of components) {
      const file = path.join(directory, component.file);
      const actual = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      if (actual !== component.sha256) throw new Error(`${component.file} does not match its digest`);
    }
    console.log(`${components.length} components match their digests`);
  ' "$decrypted" "$r1_digest" "$scheduled_backup" || fail "the decrypted backup does not match its manifest"
  rm -rf "$decrypted"

  step "Import S and M with the identity"
  logged import-scheduled openmapx backup import "$scheduled_payload" --identity "$import_dir/identity.txt" ||
    fail "backup import of S failed"
  logged import-manual openmapx backup import "$manual_payload" --identity "$import_dir/identity.txt" ||
    fail "backup import of M failed"
  rm -f "$import_dir/identity.txt"
  grep -Fq "Sidecar verified" "$work/import-scheduled.log" || fail "S was imported without sidecar verification"
  grep -Fq "Sidecar verified" "$work/import-manual.log" || fail "M was imported without sidecar verification"
  for name in "$scheduled_backup" "$manual_backup"; do
    [[ -f "$new_dir/infra/docker/backups/$name/manifest.json" ]] || fail "$name is not in the local store"
  done
}

# Runs Compose on the generation the restored postgis container was started
# from.
#   restored_compose <compose arguments>...
restored_compose() {
  local postgis directory files
  postgis="$(running_service_container postgis)"
  [[ -n "$postgis" ]] || fail "no postgis container runs"
  directory="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$postgis")"
  files="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$postgis")"
  [[ -n "$directory" && -n "$files" && "$files" != *,* ]] || fail "postgis names no single compose file"
  timeout --kill-after=30 600 docker compose --project-name "$project" --project-directory "$directory" \
    --env-file "$new_dir/infra/docker/.env" -f "$files" "$@"
}

rehearsal_restore_instance() {
  step "Restore S and stop right after the database swap"
  local status=0 pending lease service container deadline
  logged swap openmapx backup restore-instance "$scheduled_backup" --release-repository "$registry/release-manifest" --yes --stop-after-swap || status=$?
  ((status == 75)) || fail "restore-instance --stop-after-swap exited with $status, not 75"
  grep -F "Running restore-instance in release" "$work/swap.log" | grep -F "(sha256:$r1_digest)" >/dev/null ||
    fail "restore-instance did not run in R1 (sha256:$r1_digest)"

  step "Check the replay marker"
  pending="$(platform_sql <<<"SELECT backup FROM public.restore_replay_pending")"
  [[ "$pending" == "$scheduled_backup" ]] || fail "restore_replay_pending holds '${pending}', not $scheduled_backup"
  record_interrupted_inputs

  step "Start the API and data-manager on the unreplayed database"
  restored_compose up --detach --no-deps api data-manager >/dev/null || fail "could not start api and data-manager"
  for service in api data-manager; do
    deadline=$((SECONDS + 180))
    while true; do
      container="$(service_containers "$service" | head -1)"
      if [[ -n "$container" ]] &&
        docker logs "$container" 2>&1 | grep -F "$replay_pending_message" >/dev/null; then
        break
      fi
      ((SECONDS < deadline)) || fail "$service did not refuse to start on the unreplayed database"
      sleep 5
    done
    [[ "$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container")" != healthy ]] ||
      fail "$service became healthy on the unreplayed database"
  done
  restored_compose rm --stop --force api data-manager >/dev/null || fail "could not remove api and data-manager"

  step "Check that the interrupted run still holds its lease"
  lease="$(node -e '
    const state = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    if (!state.lease?.leaseId) process.exit(1);
    console.log(state.lease.leaseId);
  ' "$new_dir/infra/docker/state/restore-instance.json")" || fail "the progress file names no lease"
  # shellcheck disable=SC2016 # JavaScript template literals, not shell expansions.
  sudo -n cat "$new_dir/infra/docker/state/leases/leases.json" | LEASE="$lease" node -e '
    const { leases } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const lease = leases.find((entry) => entry.leaseId === process.env.LEASE);
    if (!lease) process.exit(1);
    console.log(`lease ${lease.leaseId} (${lease.ownerKind}) is held`);
  ' || fail "the lease store no longer holds the lease $lease of the interrupted run"

  step "Resume the restore"
  logged resume openmapx backup restore-instance "$scheduled_backup" --release-repository "$registry/release-manifest" --resume --yes ||
    fail "restore-instance --resume failed"
  grep -F "Took over the lease of the interrupted run" "$work/resume.log" >/dev/null ||
    fail "the resumed run did not take over the interrupted run's lease"
}

rehearsal_assert_restored() {
  assert_stack_healthy
  assert_proxy_rules "$(id -u)"
  step "Check the restored feed, selected catalogue and nearby places preference without the generated search table"
  assert_operator_inputs "$(id -u)"
  assert_search_omitted
  step "Check the sign-ins and the session from before the backup"
  local status count service copies line id found tag digest
  local -a services=()
  sign_in_admin
  refresh_admin_header
  status="$(api "$work/user-a.cookie-header" GET /api/saved/lists)"
  [[ "$status" == 401 ]] || fail "user A's session from before the backup answered HTTP $status, not 401"
  sign_in_user "$user_a_email" "$user_a_password" "$work/user-a-restored.cookie-header" ||
    fail "user A cannot sign in with its password"
  ! sign_in_user "$user_b_email" "$user_b_password" "$work/user-b-restored.cookie-header" ||
    fail "the erased user B can sign in"

  step "Check the saved places and the erased user"
  api_ok "$work/user-a-restored.cookie-header" GET /api/saved/lists
  [[ "$(json_get '(j.lists.find((list) => list.name === "Rehearsal A") ?? {}).placeCount ?? 0')" == 1 ]] ||
    fail "user A's saved place is missing"
  count="$(platform_sql <<<"SELECT count(*) FROM public.\"user\" WHERE email = '$user_b_email'")"
  [[ "$count" == 0 ]] || fail "the erased user B was restored: M's erasure journal was not replayed"
  count="$(platform_sql <<<"SELECT count(*) FROM public.saved_list WHERE name = 'Rehearsal B'")"
  [[ "$count" == 0 ]] || fail "the erased user B's saved places were restored"

  step "Check the secrets and the host backup policy"
  assert_secret_setting
  grep -Fxq "BACKUP_RECIPIENTS=$age_recipient" "$new_dir/infra/docker/.env" ||
    fail "the restored host does not have the rehearsal's export key"
  grep -Fxq "RETENTION_BACKUP_DAYS=$retention_days" "$new_dir/infra/docker/.env" ||
    fail "the restored host does not have the rehearsal's backup age limit"
  # The first watchdog run publishes the restored instance ID used to list copies.
  assert_backup_policy
  assert_backup_schedule "$scheduled_time"
  copies="$(wait_for_target_listing)"
  [[ " $copies " == *" $scheduled_backup "* && " $copies " == *" $manual_backup "* ]] ||
    fail "the target's listing with the vault's credentials lacks S or M: $copies"

  step "Check the rewritten user and groups"
  [[ "$(sed -n 's/^UID=//p' "$new_dir/infra/docker/.env")" == "$(id -u)" ]] ||
    fail "UID in .env is not this user's uid"
  [[ "$(id -u)" != "$old_uid" ]] || fail "the runner's uid is the old instance's"
  [[ "$(sed -n 's/^GID=//p' "$new_dir/infra/docker/.env")" == "$(stat -c %g "$new_dir")" ]] ||
    fail "GID in .env is not the instance directory's group"

  step "Check the extension's records, settings, role, data and services"
  extension_snapshot >"$work/extension-after" || fail "Restored extension does not match the inventory"
  cmp -s "$work/extension-before" "$work/extension-after" || fail "Extension decision or settings changed"
  [[ "$(platform_sql <<<"SELECT count(*) FROM admin_job WHERE type LIKE 'extension.%' OR type='service.apply'")" == 0 ]] ||
    fail "Restored obsolete extension jobs"
  [[ "$(platform_sql <<<"SELECT starts_with(shobj_description(oid,'pg_authid'),'openmapx:extension=$rehearsal_extension;schemas=') FROM pg_roles WHERE rolname='$extension_role'")" == t ]] ||
    fail "The database role lost its ownership marker"
  # Use a fresh TCP login with the restored password on stdin.
  node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).password)' \
    "$new_dir/infra/docker/state/ops-agent/extension-database/$extension_role.json" |
    docker exec -i "$(running_service_container postgis)" sh -ec '
      read -r PGPASSWORD
      export PGPASSWORD
      exec psql -X -w -U "$1" -d openmapx -h 127.0.0.1 -Atc "SELECT current_user"
    ' sh "$extension_role" | grep -Fxq "$extension_role" || fail "Restored extension login failed"
  [[ "$(installed_extension_field "$rehearsal_extension" enabled)" == true ]] ||
    fail "$rehearsal_extension is not installed and enabled"
  [[ "$(platform_sql <<<"SET ROLE $extension_role; SELECT string_agg(id || ':' || note, ',' ORDER BY id) FROM $extension_schema.rehearsal_marker;")" == "1:$marker,2:second row" ]] ||
    fail "the marker table of $extension_role was not restored"
  while IFS= read -r service; do
    [[ -z "$service" ]] || services+=("$service")
  done < <(extension_service_ids "$rehearsal_extension")
  ((${#services[@]} > 0)) || fail "$rehearsal_extension has no service"
  assert_services_healthy "${services[@]}"

  step "Check the marker file in Traefik's restored certificate volume"
  local volume
  volume="$(service_volume traefik /etc/traefik)"
  [[ "$(in_volume "$volume" 'cat /v/rehearsal-marker')" == "$volume_marker" ]] ||
    fail "the marker file in $volume was not restored"

  step "Check that every removed image was pulled back"
  stop_pull_events
  while read -r id line; do
    docker image inspect "$id" >/dev/null 2>&1 || fail "the image $id is not present again"
    found=0
    for tag in $line; do
      digest="${tag#*@}"
      if [[ "$tag" == *@sha256:* ]] && grep -F "$digest" "$work/pulls.log" >/dev/null; then
        found=1
      elif [[ "$tag" != *@* ]] && grep -xF "$tag" "$work/pulls.log" >/dev/null; then
        found=1
      fi
    done
    ((found == 1)) || fail "no pull of the image $id ($line) was logged"
  done <"$removed_images"

  step "Check the checks restore-instance recorded"
  # shellcheck disable=SC2016 # JavaScript template literals, not shell expansions.
  sudo -n cat "$new_dir/infra/docker/state/restore-instance.json" | node -e '
    const step = JSON.parse(require("node:fs").readFileSync(0, "utf8")).steps?.["9"];
    if (!Array.isArray(step?.failedChecks)) {
      console.error("step 9 recorded no failedChecks");
      process.exit(1);
    }
    if (step.problem !== undefined) {
      console.error(`step 9 could not run the checks: ${step.problem}`);
      process.exit(1);
    }
    // Step 9 runs right after `compose up -d`: a container still restarting
    // while a dependency comes up fails service.state, which the stack check
    // below covers once it settles. Health and probe failures count here.
    const failed = step.failedChecks.filter(
      (id) => id.startsWith("service.health:") || id.startsWith("service.probe:"),
    );
    if (failed.length > 0) {
      console.error(`step 9 recorded failing service checks: ${failed.join(", ")}`);
      process.exit(1);
    }
    console.log(`step 9 recorded failing checks: ${step.failedChecks.join(", ") || "none"}`);
  ' || fail "restore-instance's step 9 recorded a failing service check or could not run the checks"

  step "Check the stack"
  assert_stack_healthy
  status=0
  logged check openmapx check || status=$?
  ((status == 0)) || fail "openmapx check exited with $status"
  api_ok "$admin_header" GET /api/admin/attention
  [[ "$(json_get 'j.items.filter((item) => item.key === "backup-restored").length')" == 1 ]] ||
    fail "the attention list does not hold backup-restored once"
  status="$(curl --silent --insecure --max-time 30 --output /dev/null --write-out '%{http_code}' https://localhost/)" || true
  [[ "$status" == [23]?? ]] || fail "Traefik answered https://localhost with HTTP $status"
  api_ok "$admin_header" GET /api/status
  [[ "$(json_get '(j.services.find((service) => service.id === "postgresql") ?? {}).status')" == up ]] ||
    fail "/api/status does not report postgresql up"
}

rehearsal_export_restored_backup() {
  step "Export S through the restored host's launcher and check its manifest"
  local payload="$new_dir/rehearsal-export.omxbackup.age"
  local manifest="$new_dir/infra/docker/backups/$scheduled_backup/manifest.json"
  logged export-scheduled openmapx backup export "$scheduled_backup" --out "$payload" ||
    fail "backup export of S failed"
  age --decrypt --identity "$age_identity" "$payload" | tar -xOf - manifest.json | node -e '
    const fs = require("node:fs");
    if (!fs.readFileSync(0).equals(fs.readFileSync(process.argv[1]))) process.exit(1);
  ' "$manifest" || fail "could not decrypt the export of S and match its stored manifest"
  rm -f "$payload"
}

# Stops the image event log and removes its process id file, so the workflow
# never signals a process that reuses the id.
stop_pull_events() {
  if [[ -n "$pull_events_pid" ]]; then
    kill "$pull_events_pid" 2>/dev/null || true
    wait "$pull_events_pid" 2>/dev/null || true
    pull_events_pid=""
  fi
  rm -f "${RESTORE_REHEARSAL_EVENTS_PID_FILE:-/nonexistent}"
}

rehearsal_exit() {
  local status=$?
  trap - EXIT
  stop_pull_events
  if ((status != 0)); then
    echo "Restore rehearsal failed during: $current_step" >&2
    dump_diagnostics || true
    print_diagnostics
    if [[ -n "$instance_dir" && -d "$instance_dir/infra/docker" ]]; then
      echo "--- control status ---" >&2
      (cd "$instance_dir" &&
        timeout --kill-after=10 60 ${instance_runner[@]+"${instance_runner[@]}"} "$instance_launcher" control status) >&2 2>&1 || true
    fi
  fi
  stop_loopback_registry
  docker rm --force "$registry_name" "$minio_name" >/dev/null 2>&1 || true
  reset_compose_project
  sudo -n rm -rf -- "$old_dir" "$new_dir" "$old_launcher" "$new_launcher" 2>/dev/null || true
  sudo -n userdel "$old_user" >/dev/null 2>&1 || true
  [[ -z "$work" ]] || rm -rf "$work"
  exit "$status"
}

# Nothing is cleaned up until the preconditions pass, so a refusal never
# removes a deployment this script did not create.
rehearsal_main() {
  step "Check preconditions"
  local tool
  for tool in docker node openssl pnpm curl awk git sudo age age-keygen tar cmp; do
    command -v "$tool" >/dev/null || fail "$tool is required"
  done
  [[ "$rehearsal_extension" =~ ^[a-z0-9][a-z0-9-]*$ ]] ||
    fail "RESTORE_REHEARSAL_EXTENSION must name a catalogue extension"
  [[ "$extension_role" =~ ^[a-z_][a-z0-9_]*$ && "$extension_schema" =~ ^[a-z_][a-z0-9_]*$ ]] ||
    fail "RESTORE_REHEARSAL_EXTENSION_ROLE and RESTORE_REHEARSAL_EXTENSION_SCHEMA must be plain identifiers"
  docker info >/dev/null 2>&1 || fail "the Docker daemon is not reachable"
  sudo -n true || fail "password-less sudo is required"
  require_fresh_project
  [[ ! -e "$old_dir" && ! -e "$new_dir" ]] || fail "$old_dir or $new_dir exists already"
  ! id "$old_user" >/dev/null 2>&1 || fail "the user $old_user exists already"
  [[ "$(id -u)" != "$old_uid" ]] || fail "this user has the old instance's uid $old_uid"

  work="$(mktemp -d)"
  trap rehearsal_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  build_images
  pull_third_party_images
  start_registry
  rehearsal_install_old_instance
  rehearsal_start_minio
  rehearsal_seed_data
  rehearsal_multipart_check
  rehearsal_scheduled_backup
  rehearsal_manual_backup
  rehearsal_destroy_old_instance
  rehearsal_fetch_and_import
  rehearsal_restore_instance
  rehearsal_assert_restored
  rehearsal_export_restored_backup

  step "Done"
  echo "Restore rehearsal passed: $scheduled_backup restored with the journal of $manual_backup"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  rehearsal_main "$@"
fi
