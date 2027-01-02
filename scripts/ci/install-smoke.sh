#!/usr/bin/env bash
# Follows the documented fresh install against images built from this checkout
# and requires the stack to come up healthy and owned by the deployment user.
#
#   scripts/ci/install-smoke.sh
#
# Two fresh projects run in turn. The first renders the default selection,
# starts the infrastructure, checks the data-manager and file ownership, then
# brings up the whole stack. The second occupies port 80, requires the start to
# fail, frees the port and requires the retry to succeed.
#
# The script is destructive: it removes the compose project named "openmapx" and
# every ignored file under infra/docker when it finishes. It refuses to run
# where ignored files or project resources already exist. Run it on a Linux host
# with Docker Engine; building the web image needs about 8 GiB of memory.
#
# INSTALL_SMOKE_SKIP_BUILD=1 reuses images already tagged as the manifests name
# them. INSTALL_SMOKE_TIMEOUT_SECONDS bounds each wait (default 600).
# INSTALL_SMOKE_STORE_EXTENSION names a catalogue id or extension.json HTTPS
# URL to install, verify through the openmapx-acceptance.mjs asset beside its
# manifest across install, keep-data reinstall and full removal, and verify
# baseline restoration; empty or unset skips that case. When set, the stack
# also enables Martin with a generated MARTIN_DB_PASSWORD before the first
# render. Direct URLs require INSTALL_SMOKE_ACCEPTANCE_SHA256, the trusted
# lowercase SHA-256 of openmapx-acceptance.mjs.
# INSTALL_SMOKE_STORE_EXTENSION_SETTINGS holds space-separated key=value
# settings passed ahead of the acceptance program's --settings output
# (dispatcher keys override matching keys printed by --settings). Where the
# acceptance lock names a configurationService, the program's --configuration
# output is previewed and applied there before the first phase.
# INSTALL_SMOKE_LIFECYCLE_EXTENSION names an extension to install on the first
# project and take through disable, enable, uninstall and data removal; empty
# or unset skips that case. packed-examples builds the examples from this checkout.
# INSTALL_SMOKE_OPERATIONS=1 uses an isolated, initially empty host Docker
# configuration and adds the operations case on the first project: log driver,
# host status and storage, a stopped core service noticed across an API restart,
# the diagnostics report's filter, and, when INSTALL_SMOKE_STORE_EXTENSION is
# set, that extension's images pulled without the host's registry credentials.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"

infra="infra/docker"
env_file="$infra/.env"
project="openmapx"
timeout_seconds="${INSTALL_SMOKE_TIMEOUT_SECONDS:-600}"
work=""
admin_email="update-smoke@openmapx.org"
admin_password=""
domain="localhost"
# The host's Docker configuration directory in the operations case,
# so that case can plant a registry credential without touching the runner's.
operations_docker_config=""
# KEY=value settings configure_environment writes after its own.
environment_overrides=()
# The --set-file options of the store extension's settings, kept for the
# operations case's install of the same extension.
store_extension_setting_args=()
cookie_file=""
blocker="openmapx-install-smoke-port-80-$$"
current_step="starting"

# First-party images needed for the default selection.
built_services=(api web cli data-manager)
# The default selection and its dependencies; store-extension runs also enable
# Martin so flow-tile providers are exercised against the live tile server.
expected_services=(traefik well-known api web postgis redis redis-control data-manager)
if [[ -n "${INSTALL_SMOKE_STORE_EXTENSION:-}" ]]; then
  expected_services+=(martin)
fi
# Phrases of messages earlier releases printed while they converted or worked
# around an older installation's files. A fresh install has nothing to
# convert, so render and check must print none of them.
legacy_warning_phrases=(
  "earlier release"
  "keeps the whole checkout"
  "one-time import"
  "copied out of the checkout"
  "routes were written there too"
  "Traefik still reads its routes"
)

dockerfile_of() {
  case "$1" in
    api) echo apps/api/Dockerfile ;;
    web) echo apps/web/Dockerfile ;;
    cli) echo packages/cli/Dockerfile ;;
    data-manager) echo services/data-manager/Dockerfile ;;
    transitous-runner) echo apps/transitous-runner/Dockerfile ;;
    *) fail "no Dockerfile is known for $1" ;;
  esac
}

step() {
  current_step="$1"
  echo "==> $1"
}

fail() {
  echo "Install smoke check failed: $1" >&2
  exit 1
}

# Shared with update-smoke.sh. Capture other projects' publishers before teardown.
service_start_failed() {
  echo "--- host listeners on TCP ports 80 and 443 ---" >&2
  if command -v ss >/dev/null 2>&1; then
    sudo -n ss -ltnp '( sport = :80 or sport = :443 )' >&2 2>/dev/null ||
      ss -ltnp '( sport = :80 or sport = :443 )' >&2 || true
  fi
  echo "--- Docker port publishers ---" >&2
  if command -v docker >/dev/null 2>&1; then
    docker ps --format '{{.Names}}  {{.Ports}}' 2>/dev/null |
      grep -E ':(80|443)->' >&2 || true
  fi
  fail "$1"
}

project_containers() {
  docker ps --all --quiet --filter "label=com.docker.compose.project=$project"
}

require_fresh_project() {
  local containers volumes ignored
  [[ ! -e "$env_file" ]] || fail "$env_file already exists; this check only runs on a fresh checkout"
  containers="$(project_containers)" || fail "cannot list containers for $project"
  [[ -z "$containers" ]] || fail "the compose project '$project' already has containers"
  volumes="$(docker volume ls --quiet --filter "label=com.docker.compose.project=$project")" ||
    fail "cannot list volumes for $project"
  [[ -z "$volumes" ]] || fail "the compose project '$project' already has volumes; the check would delete them"
  ignored="$(ignored_project_files 2>&1)" || fail "cannot list ignored files under $infra"
  [[ -z "$ignored" ]] || fail "$infra contains ignored files or could not be fully inspected"
}

ignored_project_files() {
  git ls-files --others --ignored --exclude-standard --directory -- "$infra"
}

reset_compose_project() {
  docker rm --force "$blocker" >/dev/null 2>&1 || true
  project_containers | xargs -r docker rm --force --volumes >/dev/null 2>&1 || true
  docker network ls --quiet --filter "label=com.docker.compose.project=$project" |
    xargs -r docker network rm >/dev/null 2>&1 || true
  docker volume ls --quiet --filter "label=com.docker.compose.project=$project" |
    xargs -r docker volume rm >/dev/null 2>&1 || true
}

reset_project() {
  reset_compose_project
  local generated
  while IFS= read -r generated; do
    [[ -n "$generated" ]] || continue
    remove_generated "$generated"
  done < <(ignored_project_files)
}

# A path a container created as root cannot be removed by the deployment user:
# try sudo, then a container of an image the stack already uses.
remove_generated() {
  rm -rf -- "$1" 2>/dev/null && return 0
  sudo -n rm -rf -- "$1" 2>/dev/null && return 0
  docker run --rm --volume "$root/$infra:/infra" --entrypoint rm "$(manifest_image redis)" \
    -rf -- "/infra/${1#"$infra"/}" >/dev/null 2>&1 || true
}

# Logs are the only place a failed start explains itself, so each container's
# tail goes out with its state. Environment variables are never printed.
print_diagnostics() {
  echo "--- container states ---" >&2
  docker ps --all --filter "label=com.docker.compose.project=$project" \
    --format 'table {{.Names}}\t{{.State}}\t{{.Status}}' >&2 || true
  echo "--- extension containers ---" >&2
  docker ps --all --filter "label=org.openmapx.extension" \
    --format 'table {{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}' >&2 || true
  if [[ -n "${INSTALL_SMOKE_LIFECYCLE_EXTENSION:-}" ]]; then
    echo "--- extension images ---" >&2
    local ext_filter="${extension_id:-$INSTALL_SMOKE_LIFECYCLE_EXTENSION}"
    if [[ "$ext_filter" == *"://"* ]]; then
      ext_filter="$(printf '%s\n' "$ext_filter" |
        sed -E 's#^[a-zA-Z0-9+.-]+://[^/]+/##; s#/extension\.json([?#].*)?$##; s#/refs/(heads|tags)/[^/]+$##; s#/(main|master|HEAD|[0-9a-fA-F]{7,40})$##' |
        awk -F/ '{print $NF}')"
    fi
    if [[ -n "$ext_filter" ]]; then
      docker images --digests --format 'table {{.Repository}}\t{{.Tag}}\t{{.Digest}}\t{{.ID}}' 2>/dev/null |
        awk -v pat="$ext_filter" 'NR == 1 || index(tolower($0), tolower(pat)) > 0' >&2 || true
    fi
  fi
  if [[ -f "$env_file" ]] && command -v pnpm >/dev/null 2>&1; then
    echo "--- control status ---" >&2
    timeout 30 pnpm --silent openmapx control status >&2 2>&1 || true
  fi
  local container name service
  while IFS= read -r container; do
    [[ -n "$container" ]] || continue
    name="$(docker inspect --format '{{.Name}}' "$container" 2>/dev/null || echo "$container")"
    service="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$container" 2>/dev/null || true)"
    if [[ "$service" == "api" ]]; then
      echo "--- last 200 log lines of $name ---" >&2
      docker logs --timestamps --tail 200 "$container" >&2 2>&1 || true
    else
      echo "--- last 40 log lines of $name ---" >&2
      docker logs --tail 40 "$container" >&2 2>&1 || true
    fi
  done < <(project_containers)
}

on_exit() {
  local status="${1:-$?}"
  trap - EXIT
  if ((status != 0)); then
    echo "Install smoke check failed during: $current_step" >&2
    print_diagnostics
  fi
  reset_project
  [[ -z "$work" ]] || rm -rf "$work"
  exit "$status"
}
openmapx() {
  if [[ -n "${PACKED_EXAMPLE_DIR:-}" && "$1" == ext && "${3:-}" == packed-examples &&
      ( "$2" == preview || "$2" == install ) ]]; then
    pnpm -C packages/cli exec node --experimental-test-module-mocks --import tsx \
      --import "$root/scripts/ci/packed-example-downloads.mjs" src/index.ts "$@"
  else
    pnpm --silent openmapx "$@"
  fi
}

# Runs a command, shows its output and keeps it in $work/$1.log for assertions.
# Returns the command's status.
logged() {
  local name="$1"
  shift
  set +e
  "$@" 2>&1 | tee "$work/$name.log"
  local status=${PIPESTATUS[0]}
  set -e
  return "$status"
}

# An administrator account and its session cookie, as an operator creates them.
# The password is read rather than assigned, so a shell trace does not show it.
create_admin_session() {
  step "Create an administrator session"
  read -r admin_password < <(openssl rand -hex 24) || fail "could not generate the administrator password"
  local api="https://localhost"
  curl --silent --show-error --insecure --fail --max-time 30 \
    --header "content-type: application/json" --header "origin: $api" \
    --data @- "$api/api/auth/sign-up/email" >/dev/null \
    <<<"{\"email\":\"$admin_email\",\"password\":\"$admin_password\",\"name\":\"Update smoke\"}" ||
    fail "administrator sign-up failed"
  openmapx users verify "$admin_email" >/dev/null || fail "users verify failed"
  openmapx users promote "$admin_email" >/dev/null || fail "users promote failed"
  sign_in_admin
}

# Signs the administrator of create_admin_session in and keeps the session
# cookie for admin_api. A restore brings back no session, so a restored
# instance needs this again.
sign_in_admin() {
  local api="https://localhost" jar="$work/cookies"
  curl --silent --show-error --insecure --fail --max-time 30 --cookie-jar "$jar" \
    --header "content-type: application/json" --header "origin: $api" \
    --data @- "$api/api/auth/sign-in/email" >/dev/null \
    <<<"{\"email\":\"$admin_email\",\"password\":\"$admin_password\"}" ||
    fail "administrator sign-in failed"
  cookie_file="$work/session-cookie"
  (umask 077 && awk '$6 ~ /better-auth\.session_token$/ { print $6 "=" $7 }' "$jar" >"$cookie_file")
  [[ -s "$cookie_file" ]] || fail "no session cookie was issued"
}

# Runs an openmapx command as the administrator of create_admin_session.
admin_cli() {
  NODE_TLS_REJECT_UNAUTHORIZED=0 openmapx "$@" --session-file "$cookie_file" --api-origin https://localhost
}

# Calls the API as the administrator and prints the response body:
#   admin_api <METHOD> <path> [<json body>]
# The cookie reaches curl through a file descriptor and the body through stdin,
# so neither the process list nor a shell trace shows them. Only a request with
# a body declares JSON: the API refuses an empty body declared as JSON. When the
# caller sets admin_api_status_line, the HTTP status code (000 without an answer)
# ends stderr, after any error curl prints.
admin_api() {
  local method="$1" path="$2" data=()
  if (($# > 2)); then
    data=(--header "content-type: application/json" --data-binary @-)
  fi
  [[ -z "${admin_api_status_line:-}" ]] || data+=(--write-out '%{stderr}%{http_code}')
  curl --silent --show-error --insecure --fail-with-body --max-time 30 --request "$method" \
    --header @<(printf 'cookie: ' && cat "$cookie_file") --header "origin: https://localhost" \
    ${data[@]+"${data[@]}"} "https://localhost$path" <<<"${3-}"
}

# Prints non-secret state fields and the last 50 log lines of an application
# job when wait_for_job observes failure, cancellation or timeout. The job JSON
# travels over stdin so large logs never exceed Linux's environment-string limit.
print_job_diagnostics() {
  local id="$1" body="${2:-}"
  [[ -n "$body" ]] || return 0
  echo "--- job $id state ---" >&2
  node -e '
    const fs = require("node:fs");
    const job = JSON.parse(fs.readFileSync(0, "utf8"));
    const result = job.result && typeof job.result === "object" ? job.result : {};
    const obs = result.observation && typeof result.observation === "object" ? result.observation : null;
    const summary = {
      id: job.id ?? null,
      type: job.type ?? null,
      status: job.status ?? null,
      progress: job.progress ?? null,
      error: typeof job.error === "string" ? job.error : null,
      failedStep: result.failedStep ?? null,
      rollback: result.rollback ?? null,
      observation: obs
        ? {
            state: obs.state ?? null,
            reason: obs.reason ?? null,
            detail: obs.detail ?? null,
            nextCheckAt: obs.nextCheckAt ?? null,
          }
        : null,
    };
    console.log(JSON.stringify(summary, null, 2));
    console.log(`--- last 50 job log lines (${job.id ?? ""}) ---`);
    if (Array.isArray(job.logs)) {
      for (const entry of job.logs.slice(-50)) {
        if (!entry || typeof entry !== "object") continue;
        console.log(`[${entry.seq ?? ""}] [${entry.stream ?? "stdout"}] ${String(entry.line ?? "")}`);
      }
    }
  ' <<<"$body" >&2 2>/dev/null || true
}

# Waits until an application job has succeeded and fails when it failed, was
# cancelled or is still unfinished after the timeout (default $timeout_seconds):
#   wait_for_job <job id> [<timeout seconds>]
# A request that fails counts as not finished yet, since installing an
# extension can restart the API that answers it. The timeout message ends with
# what the last poll got: its HTTP status and the job status, if one was read.
# A response body is never printed; only non-secret job state and logs are.
wait_for_job() {
  local id="$1" deadline=$((SECONDS + ${2:-$timeout_seconds})) body="" last_body="" state errors code http
  local type="unknown" status="unanswered" error="" last="" admin_api_status_line=1
  errors="$(mktemp)"
  while true; do
    code=0
    body="$(admin_api GET "/api/admin/jobs/$id?source=application" 2>"$errors")" || code=$?
    http="$(sed -n '$p' "$errors" | grep -oE '^[0-9]{3}$')" || http=""
    if [[ "$http" == 000 || (-z "$http" && code -ne 0) ]]; then
      last="no HTTP answer (curl exit $code)"
    else
      last="${http:+HTTP $http, }"
      if ((code == 0)) && state="$(node -e '
        const fs = require("node:fs");
        const job = JSON.parse(fs.readFileSync(0, "utf8"));
        if (typeof job.status !== "string") process.exit(1);
        const error = typeof job.error === "string" ? job.error.replace(/\s+/g, " ").slice(0, 300) : "";
        console.log(`${job.type ?? "unknown"}\t${job.status}\t${error}`);
      ' <<<"$body" 2>/dev/null)"; then
        last_body="$body"
        IFS=$'\t' read -r type status error <<<"$state"
        last+="job status $status"
      else
        last+="no job status in the answer"
      fi
    fi
    case "$status" in
      succeeded)
        rm -f "$errors"
        return 0
        ;;
      failed | cancelled)
        rm -f "$errors"
        print_job_diagnostics "$id" "$last_body"
        fail "job $id ($type): $status${error:+ (error: $error)}"
        ;;
    esac
    if ((SECONDS >= deadline)); then
      rm -f "$errors"
      print_job_diagnostics "$id" "$last_body"
      fail "job $id ($type): $status (last poll: $last)"
    fi
    sleep $((deadline - SECONDS < 5 ? deadline - SECONDS : 5))
  done
}

# Prints the confirmation fingerprint `ext preview` shows for an extension,
# which install and update options take. The preview itself goes to stderr.
#   extension_confirmation <catalogue id or manifest URL>
extension_confirmation() {
  local output fingerprint
  output="$(openmapx ext preview "$1" 2>&1)" || {
    printf '%s\n' "$output" >&2
    fail "ext preview failed"
  }
  printf '%s\n' "$output" >&2
  fingerprint="$(grep -oE '[Cc]onfirmation"?: "?[a-f0-9]{64}' <<<"$output" | head -1 | grep -oE '[a-f0-9]{64}$')" ||
    fail "ext preview printed no confirmation"
  echo "$fingerprint"
}

install_extension() {
  openmapx ext install "$@" || fail "ext install failed"
}

# Prints one field of an installed extension as JSON, or "absent" when the
# extension is not installed:
#   installed_extension_field <extension id> <field>
installed_extension_field() {
  local body
  body="$(admin_api GET /api/admin/extensions/installed)" ||
    fail "the installed extensions could not be listed"
  BODY="$body" node -e '
    const [id, field] = process.argv.slice(1);
    const found = JSON.parse(process.env.BODY).extensions.find((entry) => entry.id === id);
    console.log(found ? JSON.stringify(found[field] ?? null) : "absent");
  ' "$1" "$2"
}

# Prints the ids of the installed extensions, one per line.
installed_extension_ids() {
  local body
  body="$(admin_api GET /api/admin/extensions/installed)" ||
    fail "the installed extensions could not be listed"
  BODY="$body" node -e '
    for (const entry of JSON.parse(process.env.BODY).extensions) console.log(entry.id);
  '
}

# Prints the ids of an installed extension's enabled services, one per line.
extension_service_ids() {
  local body
  body="$(admin_api GET /api/admin/extensions/installed)" ||
    fail "the installed extensions could not be listed"
  BODY="$body" node -e '
    const found = JSON.parse(process.env.BODY).extensions.find((entry) => entry.id === process.argv[1]);
    for (const component of found?.components ?? [])
      if (component.kind === "service" && component.enabled !== false) console.log(component.componentId);
  ' "$1"
}

# Whether the list of data kept from uninstalled extensions names the extension.
retains_extension_data() {
  local body
  body="$(admin_api GET /api/admin/extensions/retained)" || fail "the kept data could not be listed"
  BODY="$body" node -e '
    const kept = JSON.parse(process.env.BODY).retained.map((entry) => entry.extensionId);
    process.exit(kept.includes(process.argv[1]) ? 0 : 1);
  ' "$1"
}

# Whether the attention list holds an item with the key.
attention_has() {
  local body
  body="$(admin_api GET /api/admin/attention)" || fail "the attention items could not be listed"
  BODY="$body" node -e '
    const keys = JSON.parse(process.env.BODY).items.map((item) => item.key);
    process.exit(keys.includes(process.argv[1]) ? 0 : 1);
  ' "$1"
}

# The containers of a service, running or not; and the volumes that carry an
# extension's label, which the host gives every volume of its services.
service_containers() {
  docker ps --all --quiet --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1"
}
extension_volumes() {
  docker volume ls --quiet --filter "label=org.openmapx.extension=$1" | sort
}

# Fails unless every listed service has a container that runs and, where it has
# a healthcheck, is healthy:
#   assert_services_healthy <service id>...
assert_services_healthy() {
  local service container line state health
  for service in "$@"; do
    container="$(service_containers "$service" | head -1)"
    [[ -n "$container" ]] || fail "service $service has no container"
    line="$(docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container")"
    read -r state health <<<"$line"
    [[ "$state" == "running" && (-z "$health" || "$health" == "healthy") ]] ||
      fail "service $service is not healthy (${state}${health:+/$health})"
  done
}

# Fails when a listed service still has a container.
assert_services_removed() {
  local service
  for service in "$@"; do
    [[ -z "$(service_containers "$service")" ]] || fail "service $service still has a container"
  done
}

# Installs the extension a case names, with the confirmation of a preview, and
# sets extension_id, extension_services and extension_volumes_installed.
#   install_case_extension [--allow-stateless] <catalogue id or manifest URL> [<install option>...]
extension_id=""
extension_services=()
extension_volumes_installed=""
install_case_extension() {
  local allow_stateless=0 ext confirmation ids service
  if [[ "${1:-}" == "--allow-stateless" ]]; then
    allow_stateless=1
    shift
  fi
  ext="$1"
  shift
  step "Install the extension"
  confirmation="$(extension_confirmation "$ext")" || fail "the extension has no confirmation"
  install_extension "$ext" --confirmation "$confirmation" "$@"
  ids="$(installed_extension_ids)"
  [[ -n "$ids" && "$ids" != *$'\n'* ]] || fail "expected exactly one installed extension, got: ${ids:-none}"
  extension_id="$ids"
  extension_services=()
  while IFS= read -r service; do
    [[ -z "$service" ]] || extension_services+=("$service")
  done < <(extension_service_ids "$extension_id")
  if ((${#extension_services[@]} > 0)); then
    assert_services_healthy "${extension_services[@]}"
  elif ((allow_stateless == 0)); then
    fail "extension $extension_id has no service"
  fi
  extension_volumes_installed="$(extension_volumes "$extension_id")"
  if [[ -z "$extension_volumes_installed" ]] && ((allow_stateless == 0)); then
    fail "extension $extension_id has no volume"
  fi
}

# Runs a smoke fixture SQL statement as the superuser over the local socket inside the
# smoke stack's postgis container, searching only pg_catalog and pg_temp.
postgis_query() {
  local postgis
  postgis="$(service_containers postgis | head -1)"
  [[ -n "$postgis" ]] || fail "no postgis container is running"
  docker exec --env "PGOPTIONS=-c search_path=pg_catalog,pg_temp" "$postgis" \
    psql -U postgres -d openmapx -h /var/run/postgresql \
    -v ON_ERROR_STOP=1 --no-psqlrc --tuples-only --no-align -c "$1"
}

snapshot_database_roles() {
  postgis_query "SELECT rolname FROM pg_catalog.pg_roles ORDER BY rolname" | LC_ALL=C sort
}

snapshot_databases() {
  postgis_query "SELECT datname FROM pg_catalog.pg_database ORDER BY datname" | LC_ALL=C sort
}

snapshot_database_schemas() {
  postgis_query "SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%' ORDER BY nspname" | LC_ALL=C sort
}

snapshot_project_volumes() {
  docker volume ls --format '{{.Name}}' --filter "label=com.docker.compose.project=$project" | LC_ALL=C sort
}

snapshot_project_networks() {
  docker network ls --format '{{.Name}}' --filter "label=com.docker.compose.project=$project" | LC_ALL=C sort
}

assert_snapshot_matches() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$actual" != "$expected" ]]; then
    echo "--- $label baseline ---" >&2
    printf '%s\n' "$expected" >&2
    echo "--- $label after removal ---" >&2
    printf '%s\n' "$actual" >&2
    fail "$label did not return to baseline"
  fi
}

# Only the host lock or an explicit digest for a direct URL can authorize
# execution. The catalogue and the downloaded release cannot supply that trust.
download_acceptance_program() {
  local ext="$1" program="$2" body="" target expected url actual
  if [[ "$ext" == *://* ]]; then
    [[ "$ext" == https://* ]] || fail "store extension manifest URL must use https://"
  else
    body="$(admin_api GET "/api/admin/extensions/catalog/$ext")" ||
      fail "could not read catalogue entry for $ext"
  fi
  target="$(BODY="$body" node -e '
    const [selector, lockPath] = process.argv.slice(1);
    let manifest = selector;
    let digest = process.env.INSTALL_SMOKE_ACCEPTANCE_SHA256;
    if (!selector.startsWith("https://")) {
      const entry = JSON.parse(process.env.BODY);
      const pin = require(lockPath).extensions[selector];
      if (!pin || entry.id !== selector || entry.manifest !== pin.manifest ||
          !/^[a-f0-9]{64}$/.test(pin.manifestSha256) || entry.manifestSha256 !== pin.manifestSha256)
        process.exit(1);
      manifest = pin.manifest;
      digest = pin.acceptanceSha256;
    }
    const url = new URL("openmapx-acceptance.mjs", manifest);
    if (url.protocol !== "https:" || !/^[a-f0-9]{64}$/.test(digest)) process.exit(1);
    console.log(digest, url.href);
  ' -- "$ext" "$root/scripts/ci/extension-acceptance.json")" ||
    fail "no trusted acceptance digest for this manifest (direct URLs require INSTALL_SMOKE_ACCEPTANCE_SHA256)"
  read -r expected url <<<"$target"
  mkdir -p "$work/acceptance"
  curl --silent --show-error --fail --location --proto '=https' --proto-redir '=https' \
    --max-filesize 5000000 --max-time 120 --output "$program" "$url" ||
    fail "could not download acceptance program"
  [[ -s "$program" ]] || fail "downloaded acceptance program is empty"
  (( $(wc -c <"$program") <= 5000000 )) || fail "downloaded acceptance program exceeds 5000000 bytes"
  actual="$(openssl dgst -sha256 -r <"$program")" || fail "could not hash acceptance program"
  [[ "${actual%% *}" == "$expected" ]] || fail "acceptance program SHA-256 mismatch"
}

# Copies the active generation's compose file (mode 0600, owned by the
# deployment user) into $1 (mode 0600) so the acceptance program can
# read it. Falls back to sudo if another
# user owns the file.
copy_active_compose_file() {
  local destination="$1"
  local relative="state/host/configuration/current/docker-compose.generated.yml"
  local source="$root/$infra/$relative"
  (
    umask 077
    rm -f -- "$destination"
    if [[ -r "$source" ]] && cat -- "$source" >"$destination" 2>/dev/null; then
      exit 0
    fi
    if { sudo -n cat -- "$source"; } >"$destination" 2>/dev/null; then
      exit 0
    fi
    rm -f -- "$destination"
    exit 1
  ) || fail "could not read active compose file $source"
  [[ -s "$destination" ]] || fail "active compose file $source is empty"
}

# Runs the downloaded acceptance program for one phase against the smoke
# stack's self-signed HTTPS endpoint.
run_acceptance_phase() {
  local script_path="$1" phase="$2"
  local compose_copy="$work/compose-$phase.yml"
  [[ -s "$cookie_file" ]] || fail "administrator session cookie file is missing"
  step "Run acceptance program (--phase $phase)"
  # This temporary host has no minute timer to refresh the Admin service inventory.
  openmapx services recover-due || fail "host status publication failed"
  copy_active_compose_file "$compose_copy"
  NODE_TLS_REJECT_UNAUTHORIZED=0 node "$script_path" \
    --api https://localhost \
    --admin-cookie-file "$cookie_file" \
    --compose-file "$compose_copy" \
    --phase "$phase" || fail "acceptance program failed during phase $phase"
}

# Refuses before anything is installed when the pinned release of an extension is
# older than the administration this checkout expects of it: its acceptance
# program then knows no --configuration, and its service would take none. That is
# so from the change that needs it until the lock names a newer release, and no
# run can pass meanwhile.
require_configurable_release() {
  local program="$1" ext="$2" pinned output
  pinned="$(node -e '
    const pin = require(process.argv[2]).extensions[process.argv[1]];
    if (pin?.configurationService) console.log(pin.version ?? "of an unknown version");
  ' "$ext" "$root/scripts/ci/extension-acceptance.json")" ||
    fail "the acceptance lock could not be read"
  [[ -n "$pinned" ]] || return 0
  output="$(node "$program" --configuration 2>&1)" && return 0
  [[ "$output" == *"Unknown option '--configuration'"* ]] || return 0
  fail "this cannot pass yet: scripts/ci/extension-acceptance.json pins $ext $pinned, which this checkout can no longer administer or check. Wait for the next release of $ext, then update its entry there and in the extension catalogue snapshot. Nothing in this run is broken"
}

# Some extensions decide what they fetch inside their own service, by a
# configuration an operator previews and applies there, never by an extension
# setting. The lock names that service as configurationService; the program
# prints the configuration its checks need, with the reviews it accepts, for the
# instanceId of INSTALL_SMOKE_STORE_EXTENSION_SETTINGS. It is applied once: a
# reinstall that kept the data has to find it again.
apply_extension_configuration() {
  local program="$1" service container token="" output reviewed
  local -a consent=()
  local file="$work/acceptance/configuration.json" inside=/tmp/smoke-configuration.json
  service="$(node -e '
    const pin = require(process.argv[2]).extensions[process.argv[1]];
    console.log(pin?.configurationService ?? "");
  ' "$extension_id" "$root/scripts/ci/extension-acceptance.json")" ||
    fail "the acceptance lock could not be read"
  [[ -n "$service" ]] || return 0
  step "Apply the configuration the acceptance program needs"
  (umask 077 && node "$program" --configuration >"$file") ||
    fail "acceptance program --configuration failed"
  [[ -s "$file" ]] || fail "the acceptance program printed no configuration; name an instanceId setting"
  container="$(service_containers "$service" | head -1)"
  [[ -n "$container" ]] || fail "no $service container is running"
  docker exec --interactive "$container" sh -c "cat >$inside" <"$file" ||
    fail "could not copy the configuration into $service"
  # A healthy first start can still be installing what its image carries.
  local deadline=$((SECONDS + timeout_seconds))
  until output="$(docker exec "$container" node dist/instance.js preview --file "$inside" --json)"; do
    ((SECONDS < deadline)) || fail "the configuration cannot be applied: $output"
    sleep 5
  done
  # Only this disposable installation accepts the exact costs reviewed in its lock.
  # A new warning needs review even when the feed selection has not changed.
  reviewed="$(node -e '
    const pin = require(process.argv[2]).extensions[process.argv[1]];
    const { token, capacity } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    if (!/^\d+\.[0-9a-f]{64}$/.test(token)) process.exit(1);
    const costs = capacity?.uncertain ?? [];
    if (!Array.isArray(costs) || (costs.length &&
        JSON.stringify(costs) !== JSON.stringify(pin.acceptedUncertainCosts))) {
      console.error("unreviewed cost in the test installation");
      process.exit(1);
    }
    console.log(token, costs.length ? "accepted" : "none");
  ' "$extension_id" "$root/scripts/ci/extension-acceptance.json" <<<"$output")" ||
    fail "the configuration preview needs review"
  token="${reviewed%% *}"
  if [[ "${reviewed#* }" == accepted ]]; then
    consent+=(--accept-uncertain-cost)
  fi
  docker exec "$container" node dist/instance.js apply --file "$inside" \
    --preview "$token" --reason "install smoke" --actor install-smoke ${consent[@]+"${consent[@]}"} ||
    fail "the previewed configuration was not applied"
}

# Fails unless the extension's volumes are the ones it had after its install.
assert_extension_volumes_kept() {
  [[ "$(extension_volumes "$extension_id")" == "$extension_volumes_installed" ]] ||
    fail "the volumes of $extension_id changed: $(extension_volumes "$extension_id" | tr '\n' ' ')"
}

manifest_image() {
  if [[ "$1" == cli ]]; then echo openmapx-cli:local; return; fi
  node -e '
    const { container: c } = require(process.argv[1]);
    console.log(`${c.image}:${c.tag}${c.digest ? `@${c.digest}` : ""}`);
  ' "$root/services/$1/service.json"
}

# Replaces KEY= in the env file, or the commented template line, or appends it.
# The value travels in the environment so it never appears in a process list.
set_env() {
  local key="$1" value="$2" pattern tmp
  if grep -q "^$key=" "$env_file"; then
    pattern="^$key="
  elif grep -q "^# \{0,1\}$key=" "$env_file"; then
    pattern="^# ?$key="
  else
    pattern=""
  fi
  tmp="$(mktemp "$env_file.XXXXXX")"
  KEY="$key" VALUE="$value" PATTERN="$pattern" awk '
    BEGIN { done = 0 }
    !done && ENVIRON["PATTERN"] != "" && $0 ~ ENVIRON["PATTERN"] {
      print ENVIRON["KEY"] "=" ENVIRON["VALUE"]
      done = 1
      next
    }
    { print }
    END { if (!done) print ENVIRON["KEY"] "=" ENVIRON["VALUE"] }
  ' "$env_file" >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$env_file"
}

# Writes a fresh random secret to KEY. A hosted run masks the value first, in
# the caller: the mask command must reach the runner's log, and a command
# substitution would swallow it and put it in the value.
set_env_secret() {
  local secret
  secret="$(openssl rand -hex 32)"
  [[ -z "${GITHUB_ACTIONS:-}" ]] || echo "::add-mask::$secret"
  set_env "$1" "$secret"
}

# Pulled up front so the start steps stay readable and a slow registry does not
# count against their waits.
pull_third_party_images() {
  step "Pull the third-party images"
  local services=(postgis redis redis-control traefik well-known) service
  if [[ -n "${INSTALL_SMOKE_STORE_EXTENSION:-}" ]]; then
    services+=(martin)
  fi
  for service in "${services[@]}"; do
    docker pull --quiet "$(manifest_image "$service")" >/dev/null
  done
}

# The images build side by side and start from the layers main published with its
# releases (.github/workflows/docker.yml), so only what this checkout changed is
# built. Without that cache a build is only slower. Each log is printed whole.
build_images() {
  local service image index logs failed=""
  local building=() pids=()
  for service in "${built_services[@]}"; do
    image="$(manifest_image "$service")"
    if [[ -n "${INSTALL_SMOKE_SKIP_BUILD:-}" ]]; then
      docker image inspect "$image" >/dev/null 2>&1 || fail "image $image is not available locally"
      continue
    fi
    building+=("$image")
  done
  if [[ "${#building[@]}" == 0 ]]; then return; fi

  step "Build ${building[*]}"
  logs="$(mktemp -d)"
  for index in "${!building[@]}"; do
    service="${built_services[$index]}"
    docker build --file "$(dockerfile_of "$service")" --tag "${building[$index]}" \
      --cache-from "type=registry,ref=ghcr.io/openmapx/$service:buildcache" \
      . >"$logs/$index" 2>&1 &
    pids+=("$!")
  done
  for index in "${!pids[@]}"; do
    wait "${pids[$index]}" || failed="$failed ${building[$index]}"
    echo "==> Build log of ${building[$index]}"
    cat "$logs/$index"
  done
  rm -r "$logs"
  if [[ -n "$failed" ]]; then fail "could not build$failed"; fi
}

# Documented steps 1 and 2: protect the checkout, then write an env file from
# the template with fresh random secrets. Nothing here is printed.
configure_environment() {
  step "Install dependencies and write the environment"
  pnpm install --frozen-lockfile
  chmod go-w . infra "$infra" "$infra/secrets"
  cp "$infra/.env.example" "$env_file"
  chmod 600 "$env_file"
  set_env DOMAIN "$domain"
  # The runner can already have an outbound proxy on 127.0.0.2:443.
  # All HTTPS smoke clients use localhost. Do not claim every interface.
  set_env TRAEFIK_HOST_PORT_443 127.0.0.1:443
  set_env ACME_EMAIL install-smoke@openmapx.org
  set_env_secret POSTGRES_PASSWORD
  set_env_secret BETTER_AUTH_SECRET
  set_env OPENMAPX_HOST_DIR "$root"
  set_env NOTABLE_PLACES_REFRESH_CRON off
  set_env OPENMAPX_RELEASE local
  local override
  for override in ${environment_overrides[@]+"${environment_overrides[@]}"}; do
    set_env "${override%%=*}" "${override#*=}"
  done
  if [[ -n "${INSTALL_SMOKE_STORE_EXTENSION:-}" ]]; then
    set_env_secret MARTIN_DB_PASSWORD
    openmapx services enable martin || fail "could not enable martin"
  fi
}

# Fails when $work/$1.log holds a message about converting an older
# installation, and prints those lines.
assert_no_legacy_warnings() {
  local log="$work/$1.log" phrase lines
  local patterns=()
  [[ -f "$log" ]] || fail "$log is missing"
  for phrase in "${legacy_warning_phrases[@]}"; do
    patterns+=(-e "$phrase")
  done
  if lines="$(grep --ignore-case --fixed-strings "${patterns[@]}" -- "$log")"; then
    echo "--- messages about an older installation in the $1 output ---" >&2
    printf '%s\n' "$lines" >&2
    fail "$1 printed a message about converting an older installation"
  fi
}

# Documented steps 3 and 4. The release selection is local, so there is no
# release to resolve: the services use the images built above.
render_stack() {
  step "Render the compose stack"
  logged selected openmapx services selected || fail "services selected failed"
  logged release-status openmapx compose release --status || fail "compose release --status failed"
  logged render openmapx compose render || fail "compose render failed"
  assert_no_legacy_warnings render
}

# Documented step 5, after the start itself.
assert_data_manager_status() {
  step "Check the data-manager status"
  local deadline=$((SECONDS + timeout_seconds)) body=""
  until body="$(curl --fail --silent --show-error --max-time 10 http://localhost:4000/status 2>/dev/null)"; do
    ((SECONDS < deadline)) || fail "http://localhost:4000/status did not answer within ${timeout_seconds}s"
    sleep 3
  done
  BODY="$body" node -e '
    const status = JSON.parse(process.env.BODY);
    if (status.ok !== true || status.dataDir !== "/data") {
      console.error(`unexpected status: ok=${status.ok} dataDir=${status.dataDir}`);
      process.exit(1);
    }
  ' || fail "the data-manager status does not report ok with dataDir /data"
}

# `check` logs ownership problems as errors without failing the command, so the
# assertion reads its output as well as its status. With a service that is not
# started yet as argument, the check has to fail and name it, and may report
# nothing but stopped services.
assert_check_clean() {
  step "Check the deployment with openmapx check"
  local not_started="${1:-}" status=0 problems
  logged check openmapx check --no-probe || status=$?
  if [[ -n "$not_started" ]]; then
    ((status == 1)) || fail "openmapx check exited with $status while $not_started is not running"
    grep 'Not running: ' "$work/check.log" | grep -qw -- "$not_started" ||
      fail "openmapx check did not name $not_started as not running"
  else
    ((status == 0)) || fail "openmapx check exited with $status"
  fi
  problems="$(grep '✗' "$work/check.log" | grep -v 'Not running: ' || true)"
  if [[ -n "$problems" ]]; then
    echo "--- problems reported by openmapx check ---" >&2
    echo "$problems" >&2
    fail "openmapx check reported problems"
  fi
  assert_no_legacy_warnings check
}

# Every container of the project is running and, where it has a healthcheck,
# healthy; every service of the default selection is present.
assert_stack_healthy() {
  step "Wait for every service to be healthy"
  local deadline=$((SECONDS + timeout_seconds)) container line service state health present pending
  while true; do
    pending=""
    present=" "
    while IFS= read -r container; do
      [[ -n "$container" ]] || continue
      line="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container")"
      read -r service state health <<<"$line"
      present+="$service "
      if [[ "$state" != "running" || (-n "$health" && "$health" != "healthy") ]]; then
        pending+=" $service(${state}${health:+/$health})"
      fi
    done < <(project_containers)
    for service in "${expected_services[@]}"; do
      [[ "$present" == *" $service "* ]] || pending+=" $service(missing)"
    done
    [[ -n "$pending" ]] || return 0
    if ((SECONDS >= deadline)); then
      fail "not healthy after ${timeout_seconds}s:$pending"
    fi
    sleep 5
  done
}

assert_unprivileged_stack() {
  step "Check every service for host control mounts and listeners"
  local physical containers container mounts source destination path config
  physical="$(cd "$root" && pwd -P)"
  containers="$(project_containers)" || fail "cannot list project containers"
  [[ -n "$containers" ]] || fail "no project containers"
  while IFS= read -r container; do
    config="$(docker inspect --format '{{.Name}} {{json .Config.ExposedPorts}}' "$container")" || fail "cannot inspect service"
    [[ "$config" != *openmapx-ops-agent* && "$config" != *4300/tcp* ]] || fail "host control exposed by $container"
    # Captured first: a failing inspect must fail the check, not read as no mounts.
    mounts="$(docker inspect --format '{{range .Mounts}}{{.Source}}{{"\t"}}{{.Destination}}{{"\n"}}{{end}}' "$container")" ||
      fail "docker inspect could not read the mounts of container $container"
    while IFS=$'\t' read -r source destination; do
      [[ -n "$source$destination" ]] || continue
      for path in "$source" "$destination"; do
        if [[ "$path" == "$root" || "$path" == "$physical" || "$path" == */docker.sock || "$path" == */.docker || "$path" == */.docker/* ]]; then
          fail "a service mounts host control files: $source -> $destination"
        fi
      done
    done <<<"$mounts"
  done <<<"$containers"
}

# An installed integration's bundle, imported from the integration code cache
# inside the running API container with the image's paths and the API's user,
# shares the host's SDK, zod and place resolver registry. The container's PID 1
# is tini, so the event-loop watchdog's kill can end the API.
assert_installed_code_loading() {
  step "Check that cached integration code shares the API's modules"
  local api_container verdict
  api_container="$(docker ps --quiet --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=api")" ||
    fail "docker ps could not list the api containers"
  [[ -n "$api_container" ]] || fail "no api container is running"
  verdict="$(docker exec -i "$api_container" node --import tsx/esm --input-type=module - < scripts/smoke/installed-code-loading.mjs | tail -n 1)" ||
    verdict=""
  [[ "$verdict" == '{"ok":true}' ]] ||
    fail "the installed-code check in the api container failed: ${verdict:-no verdict}"
  # Without a writable runtime mount the API only logs a warning and runs
  # without automatic safe mode.
  docker exec "$api_container" sh -c 'test -w /var/lib/openmapx/runtime && test -s /var/lib/openmapx/runtime/boot-marker.json' ||
    fail "the api cannot write its runtime directory"
}

start_infrastructure() {
  step "Start the infrastructure services"
  logged start openmapx services start postgis redis redis-control traefik api data-manager ||
    service_start_failed "services start failed"
  logged status openmapx services status || fail "services status failed"
  assert_data_manager_status
}

case_install() {
  step "Case: fresh install"
  reset_project
  configure_environment
  render_stack
  start_infrastructure
  assert_check_clean web
  step "Bring up the full stack"
  logged up openmapx compose up || service_start_failed "compose up failed"
  assert_stack_healthy
  assert_unprivileged_stack
  assert_installed_code_loading
  assert_check_clean
}

# A start that fails on a taken port must leave the project able to start once
# the port is free.
case_retry_after_failed_start() {
  step "Case: start fails on a taken port, then succeeds on retry"
  reset_project
  configure_environment
  render_stack
  step "Occupy port 80"
  docker run --detach --name "$blocker" --publish 80:80 --entrypoint tail \
    "$(manifest_image redis)" -f /dev/null >/dev/null
  step "Start while port 80 is taken"
  if logged blocked openmapx services start postgis redis redis-control traefik api data-manager; then
    fail "services start succeeded although port 80 was taken"
  fi
  grep -qiE 'already allocated|address already in use' "$work/blocked.log" ||
    fail "the start failed, but not because port 80 was taken"
  step "Free port 80 and retry"
  docker rm --force "$blocker" >/dev/null
  start_infrastructure
  assert_check_clean web
}

record_extension_baseline() {
  step "Record database and Docker baseline"
  baseline_roles="$(snapshot_database_roles)" || fail "could not list baseline database roles"
  [[ -n "$baseline_roles" ]] || fail "baseline database roles list is empty"
  baseline_databases="$(snapshot_databases)" || fail "could not list baseline databases"
  [[ -n "$baseline_databases" ]] || fail "baseline databases list is empty"
  baseline_schemas="$(snapshot_database_schemas)" || fail "could not list baseline database schemas"
  [[ -n "$baseline_schemas" ]] || fail "baseline database schemas list is empty"
  baseline_volumes="$(snapshot_project_volumes)" || fail "could not list baseline project volumes"
  baseline_networks="$(snapshot_project_networks)" || fail "could not list baseline project networks"
}

assert_extension_baseline() {
  step "Verify database and Docker state match the baseline"
  local after_roles after_databases after_schemas after_volumes after_networks
  after_roles="$(snapshot_database_roles)" || fail "could not list database roles after removal"
  after_databases="$(snapshot_databases)" || fail "could not list databases after removal"
  after_schemas="$(snapshot_database_schemas)" ||
    fail "could not list database schemas after removal"
  after_volumes="$(snapshot_project_volumes)" ||
    fail "could not list project volumes after removal"
  after_networks="$(snapshot_project_networks)" ||
    fail "could not list project networks after removal"
  assert_snapshot_matches "database roles" "$baseline_roles" "$after_roles"
  assert_snapshot_matches "databases" "$baseline_databases" "$after_databases"
  assert_snapshot_matches "database schemas" "$baseline_schemas" "$after_schemas"
  assert_snapshot_matches "project volumes" "$baseline_volumes" "$after_volumes"
  [[ -z "$(extension_volumes "$extension_id")" ]] || fail "a volume of $extension_id is left"
  assert_snapshot_matches "project networks" "$baseline_networks" "$after_networks"
}

catalog_redis() {
  docker exec -i "$(service_containers redis)" sh -ec '
    export REDISCLI_AUTH="$(cat /run/secrets/redis-password)"
    exec redis-cli --raw "$@"
  ' sh "$@"
}

case_packed_examples() {
  local baseline_roles baseline_databases baseline_schemas baseline_volumes baseline_networks
  local packed="$work/packed" baseline_containers
  record_extension_baseline
  baseline_containers="$(snapshot_project_containers)"

  step "Scaffold and pack the search, place information and map examples"
  pnpm -C packages/extension-cli build
  node scripts/ci/pack-extension-examples.mjs "$packed"

  # Preserve the selected store and its withdrawal data. Only the two host
  # commands that fetch the sample archives use the local download fixture.
  admin_api GET /api/admin/extensions/catalog >/dev/null
  catalog_redis GET extstore:catalog >"$packed/catalog.json"
  node -e '
    const catalog = require(process.argv[1]);
    const entry = require(process.argv[2]);
    if (catalog.entries.some(e => e.id === entry.id)) throw Error("Duplicate example id");
    catalog.entries.push(entry);
    process.stdout.write(JSON.stringify(catalog));
  ' "$packed/catalog.json" "$packed/entry.json" | catalog_redis -x SET extstore:catalog | grep -x OK >/dev/null
  PACKED_EXAMPLE_DIR="$packed" install_case_extension --allow-stateless packed-examples
  catalog_redis DEL extstore:catalog >/dev/null
  [[ "$extension_id" == packed-examples ]] || fail "unexpected installed extension"

  # Select only the local provider for the next generation. A fresh stack
  # has no saved order. Fail on conflict instead of replacing operator data.
  postgis_query "INSERT INTO public.integration_config (integration_id, config)
    VALUES ('geocoding', '{\"providerOrder\":[\"sample-search\"]}')" >/dev/null
  check_disable_enable

  exercise_packed_examples
  finish_extension_lifecycle
  [[ "$(postgis_query "SELECT count(*) FROM (
      SELECT integration_id FROM public.extension_migration
      UNION ALL SELECT integration_id FROM public.integration_task_run
    ) AS records WHERE integration_id = 'sample-overlay'")" == 0 ]] ||
    fail "purge left sample migrations or scheduled task records"
  assert_extension_baseline
  assert_snapshot_matches "project containers" "$baseline_containers" "$(snapshot_project_containers)"
}

exercise_packed_examples() {
  local deadline
  step "Check search, place knowledge, GeoJSON and scheduled cleanup"
  admin_api GET '/api/integrations/geocoding/geocode?q=Sample%20Observatory' | node -e '
    const [place] = JSON.parse(require("node:fs").readFileSync(0));
    if (place?.id !== "sample-search:observatory" || place.provider !== "sample-search")
      throw Error("Sample search result missing");
  '
  admin_api GET /api/places/sample-search%3Aobservatory | node -e '
    const place = JSON.parse(require("node:fs").readFileSync(0));
    if (!place.facts?.some(f => f.label === "Telescope" && f.value === "Sample refractor"))
      throw Error("Sample knowledge missing");
  '
  admin_api GET /api/integrations/sample-overlay/items | node -e '
    const body = JSON.parse(require("node:fs").readFileSync(0));
    const point = body.features.find(f => f.id === "observatory")?.geometry;
    if (body.type !== "FeatureCollection" || point?.type !== "Point" ||
        point.coordinates[0] !== 13.405 || point.coordinates[1] !== 52.52)
      throw Error("Sample overlay point missing");
  '
  deadline=$((SECONDS + 120))
  until [[ "$(postgis_query "SELECT id FROM ext_sample_overlay.item
      WHERE EXISTS (SELECT 1 FROM public.integration_task_run WHERE integration_id = 'sample-overlay'
        AND task_name = 'refresh-items' AND status = 'succeeded') ORDER BY id")" == observatory ]]; do
    (( SECONDS < deadline )) || fail "scheduled cleanup did not leave just the current item"
    sleep 3
  done

  step "Make the installed overlay fail during setup"
  postgis_query "DELETE FROM public.integration_config WHERE integration_id = 'geocoding';
    INSERT INTO ext_sample_overlay.item (id, title, lng, lat) VALUES ('fail-load', 'Fail', 0, 0)" >/dev/null
  docker restart openmapx-api >/dev/null
  wait_services_healthy api
  admin_api GET /api/admin/integrations/sample-overlay | node -e '
    const overlay = JSON.parse(require("node:fs").readFileSync(0));
    if (overlay.loadState !== "failed" || overlay.loadErrorPhase !== "setup" ||
        !overlay.loadError?.includes("packed example refused startup"))
      throw Error("Did not observe the injected setup failure");
  '

  step "Disable with the API stopped and recover online"
  docker stop openmapx-api >/dev/null
  openmapx ext disable "$extension_id" --offline
  docker start openmapx-api >/dev/null
  wait_services_healthy api
  openmapx ext recover "$extension_id"
  [[ "$(installed_extension_field "$extension_id" enabled)" == false ]] ||
    fail "offline disable did not persist"
  [[ "$(curl -ksS --max-time 30 -o /dev/null -w '%{http_code}' https://localhost/api/integrations/sample-overlay/items)" == 404 ]] ||
    fail "disabled overlay route still available"
  admin_api GET /api/status | node -e '
    const body = JSON.parse(require("node:fs").readFileSync(0));
    const status = id => body.services?.find(s => s.id === id)?.status ?? "missing";
    const states = { unavailable: body.unavailable, postgresql: status("postgresql"), redis: status("redis") };
    if (states.unavailable !== false || states.postgresql !== "up" || states.redis !== "up")
      throw Error(`API dependencies unhealthy after recovery: ${JSON.stringify(states)}`);
  '
}

snapshot_project_containers() {
  docker ps --all --filter "label=com.docker.compose.project=$project" --format '{{.Names}}' | LC_ALL=C sort
}

# Installs the store extension named by INSTALL_SMOKE_STORE_EXTENSION (a
# catalogue id or HTTPS extension.json URL), verifies it with the
# openmapx-acceptance.mjs asset shipped beside its manifest across install,
# keep-data reinstall and full removal, and requires database roles, databases,
# schemas, volumes and networks to return to baseline.
case_store_extension() {
  local ext="${INSTALL_SMOKE_STORE_EXTENSION:-}"
  [[ -n "$ext" ]] || return 0
  step "Case: store extension"

  local baseline_roles baseline_databases baseline_schemas baseline_volumes baseline_networks
  record_extension_baseline

  [[ -s "$cookie_file" ]] || create_admin_session

  step "Download the extension acceptance program"
  local acceptance_script="$work/acceptance/openmapx-acceptance.mjs"
  download_acceptance_program "$ext" "$acceptance_script"
  require_configurable_release "$acceptance_script" "$ext"

  step "Collect store extension settings"
  local settings_pairs=() input_pairs=() program_settings line
  if [[ -n "${INSTALL_SMOKE_STORE_EXTENSION_SETTINGS:-}" ]]; then
    read -r -a input_pairs <<<"$INSTALL_SMOKE_STORE_EXTENSION_SETTINGS"
    for line in ${input_pairs[@]+"${input_pairs[@]}"}; do
      [[ -n "$line" ]] || continue
      settings_pairs+=("$line")
    done
  fi
  program_settings="$(node "$acceptance_script" --settings)" ||
    fail "acceptance program --settings failed"
  while IFS= read -r line; do
    line="${line%$'\r'}"
    [[ -n "$line" ]] || continue
    settings_pairs+=("$line")
  done <<<"$program_settings"

  # Pass every setting via a mode-0600 file so secret settings stay off the
  # command line without depending on preview text formatting. Deduplicate by
  # key so dispatcher-provided settings override same-key lines from --settings.
  local settings_dir="$work/store-extension-settings"
  local setting_args=() seen_keys=()
  local setting_index=0 pair key value setting_file seen existing
  (umask 077 && mkdir -p "$settings_dir")
  for pair in ${settings_pairs[@]+"${settings_pairs[@]}"}; do
    [[ "$pair" == *=* && -n "${pair%%=*}" ]] ||
      fail "invalid store-extension setting (expected key=value)"
    key="${pair%%=*}"
    value="${pair#*=}"
    seen=0
    for existing in ${seen_keys[@]+"${seen_keys[@]}"}; do
      if [[ "$existing" == "$key" ]]; then
        seen=1
        break
      fi
    done
    ((seen == 0)) || continue
    seen_keys+=("$key")
    setting_index=$((setting_index + 1))
    setting_file="$settings_dir/setting-$setting_index"
    (umask 077 && printf '%s\n' "$value" >"$setting_file")
    setting_args+=(--set-file "$key=$setting_file")
  done
  store_extension_setting_args=(${setting_args[@]+"${setting_args[@]}"})

  install_case_extension --allow-stateless "$ext" ${setting_args[@]+"${setting_args[@]}"}
  apply_extension_configuration "$acceptance_script"
  run_acceptance_phase "$acceptance_script" install
  if [[ "${INSTALL_SMOKE_LIFECYCLE_EXTENSION:-}" == "$ext" ]]; then
    check_disable_enable
  fi

  step "Uninstall the store extension and keep its data"
  openmapx ext remove "$extension_id"
  [[ "$(installed_extension_field "$extension_id" enabled)" == absent ]] ||
    fail "$extension_id is still installed after removal"
  if ((${#extension_services[@]} > 0)); then
    assert_services_removed "${extension_services[@]}"
  fi
  retains_extension_data "$extension_id" || fail "the kept data of $extension_id is not listed"

  step "Reinstall the store extension"
  install_case_extension --allow-stateless "$ext" ${setting_args[@]+"${setting_args[@]}"}
  run_acceptance_phase "$acceptance_script" reinstall

  step "Uninstall the store extension and remove its data"
  openmapx ext remove "$extension_id"
  openmapx ext purge "$extension_id" --yes
  [[ "$(installed_extension_field "$extension_id" enabled)" == absent ]] ||
    fail "$extension_id is still installed after purge"
  if ((${#extension_services[@]} > 0)); then
    assert_services_removed "${extension_services[@]}"
  fi
  ! retains_extension_data "$extension_id" || fail "data of $extension_id is still listed as kept"

  run_acceptance_phase "$acceptance_script" removed

  assert_extension_baseline
}

# An installed extension is disabled, enabled, uninstalled with its data kept
# and its kept data removed, on the stack case_install left running. The
# extension is the one INSTALL_SMOKE_LIFECYCLE_EXTENSION names: a catalogue id
# or the HTTPS URL of an extension.json with at least one service that has a
# named volume.
case_extension_lifecycle() {
  step "Case: extension lifecycle"
  local ext="$INSTALL_SMOKE_LIFECYCLE_EXTENSION"
  [[ -s "$cookie_file" ]] || create_admin_session
  if [[ "$ext" == packed-examples ]]; then
    case_packed_examples
    return
  fi
  install_case_extension "$ext"

  check_disable_enable
  finish_extension_lifecycle
}

check_disable_enable() {
  step "Disable the extension"
  openmapx ext disable "$extension_id"
  assert_services_removed "${extension_services[@]}"
  assert_extension_volumes_kept
  [[ "$(installed_extension_field "$extension_id" enabled)" == false ]] ||
    fail "the installed list does not report $extension_id as disabled"

  step "Enable the extension"
  openmapx ext enable "$extension_id"
  assert_services_healthy "${extension_services[@]}"
  [[ "$(installed_extension_field "$extension_id" enabled)" == true ]] ||
    fail "the installed list does not report $extension_id as enabled"

}

finish_extension_lifecycle() {
  step "Uninstall the extension and keep its data"
  openmapx ext remove "$extension_id"
  [[ "$(installed_extension_field "$extension_id" enabled)" == absent ]] ||
    fail "$extension_id is still installed"
  assert_services_removed "${extension_services[@]}"
  retains_extension_data "$extension_id" || fail "the kept data of $extension_id is not listed"
  assert_extension_volumes_kept

  step "Remove the kept data"
  openmapx ext purge "$extension_id" --yes
  [[ -z "$(extension_volumes "$extension_id")" ]] || fail "a volume of $extension_id is left"
  ! retains_extension_data "$extension_id" || fail "data of $extension_id is still listed as kept"
}

# The host's Docker configuration for the operations case: an empty
# config.json in a directory of its own, readable by the deployment user only.
prepare_operations_docker_config() {
  operations_docker_config="$work/docker-config"
  (umask 077 && mkdir -p "$operations_docker_config" &&
    printf '{}\n' >"$operations_docker_config/config.json")
}

# Waits until every listed service runs and, where it has a healthcheck, is
# healthy, and fails after $timeout_seconds:
#   wait_services_healthy <service id>...
wait_services_healthy() {
  local deadline=$((SECONDS + timeout_seconds)) service container line state health pending
  while true; do
    pending=""
    for service in "$@"; do
      container="$(service_containers "$service" | head -1)"
      if [[ -z "$container" ]]; then
        pending+=" $service(missing)"
        continue
      fi
      line="$(docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container")" ||
        fail "docker inspect could not read the state of $service ($container)"
      read -r state health <<<"$line"
      if [[ "$state" != "running" || (-n "$health" && "$health" != "healthy") ]]; then
        pending+=" $service(${state}${health:+/$health})"
      fi
    done
    [[ -n "$pending" ]] || return 0
    ((SECONDS < deadline)) || fail "not healthy after ${timeout_seconds}s:$pending"
    sleep 5
  done
}

# Whether the services list answer reports every listed service as not
# running (exited, created or not running):
#   services_stopped_in <services list body> <service id>...
services_stopped_in() {
  BODY="$1" node -e '
    const ids = process.argv.slice(1);
    const { services = [] } = JSON.parse(process.env.BODY);
    const stopped = new Set(["exited", "created", "not-running"]);
    const running = ids.filter((id) => !stopped.has(services.find((s) => s.id === id)?.status));
    if (running.length > 0) {
      console.error(`still running for the API: ${running.join(", ")}`);
      process.exit(1);
    }
  ' "${@:2}"
}

# Waits until the API reports every listed service as not running, and fails
# after the timeout. The API shares one container reading for up to 10 seconds
# between its pages, its checks and the diagnostics report, so a report made
# right after docker stop can still see the services running:
#   wait_services_stopped_in_api <timeout seconds> <service id>...
wait_services_stopped_in_api() {
  local timeout="$1" deadline=$((SECONDS + $1)) body=""
  shift
  until body="$(admin_api GET /api/admin/services 2>/dev/null)" &&
    services_stopped_in "$body" "$@" 2>/dev/null; do
    if ((SECONDS >= deadline)); then
      [[ -z "$body" ]] || services_stopped_in "$body" "$@" || true
      fail "the API did not report $* as stopped within ${timeout}s"
    fi
    sleep 3
  done
}

# Fails unless the container's recent log holds the text, so a check that a
# report leaves out a planted value cannot pass because the value never
# reached the log:
#   assert_log_contains <container> <text>
assert_log_contains() {
  local output
  output="$(docker logs --tail 50 "$1" 2>&1)" || fail "docker logs could not read $1"
  grep -qF -e "$2" <<<"$output" || fail "the planted text $2 did not reach the log of $1"
}

# Prints one field of an attention item as JSON, or "absent" when the list
# holds no item with the key:
#   attention_field <key> <field>
attention_field() {
  local body
  body="$(admin_api GET /api/admin/attention)" || fail "the attention items could not be listed"
  BODY="$body" node -e '
    const [key, field] = process.argv.slice(1);
    const found = JSON.parse(process.env.BODY).items.find((item) => item.key === key);
    console.log(found ? JSON.stringify(found[field] ?? null) : "absent");
  ' "$1" "$2"
}

# Waits until the attention list holds (present) or no longer holds (absent)
# an item with the key, and fails after the timeout:
#   wait_for_attention present|absent <key> <timeout seconds>
wait_for_attention() {
  local want="$1" key="$2" deadline=$((SECONDS + $3)) seen
  while true; do
    if attention_has "$key"; then seen=present; else seen=absent; fi
    [[ "$seen" != "$want" ]] || return 0
    ((SECONDS < deadline)) || fail "the attention item $key is still $seen after $3s"
    sleep 10
  done
}

# Counts the notification rows of an attention key, whatever their status.
notification_rows() {
  postgis_query "SELECT count(*) FROM public.attention_notification WHERE attention_key = '$1'" ||
    fail "the notifications of $1 could not be counted"
}

# Whether a system/storage answer has figures for every filesystem. On a
# one-disk host one entry stands for several: a filesystem is the entry with
# its id or the entry whose sharedWith names it.
storage_has_figures() {
  BODY="$1" node -e '
    const { filesystems = [] } = JSON.parse(process.env.BODY);
    const missing = ["data", "backups", "state", "docker"].filter((id) => {
      const entry = filesystems.find((fs) => fs.id === id || fs.sharedWith.includes(id));
      return !entry || !(entry.totalBytes > 0) || typeof entry.freeBytes !== "number";
    });
    if (missing.length > 0) {
      console.error(`no storage figures for ${missing.join(", ")}`);
      process.exit(1);
    }
  '
}

# Fails when the report holds any of the values, and names each one it holds:
#   assert_report_clean <report> <value>...
assert_report_clean() {
  local report="$1" value count leaks=""
  shift
  for value in "$@"; do
    [[ -n "$value" ]] || continue
    count="$(grep -c -F -e "$value" -- "$report" || true)"
    ((count == 0)) || leaks+=" $value($count)"
  done
  [[ -z "$leaks" ]] || fail "the diagnostics report holds planted or identifying values:$leaks"
}

# As assert_report_clean for addresses, which match only as whole addresses,
# so 10.1.0.4 does not match 10.1.0.45:
#   assert_report_without_addresses <report> <address>...
assert_report_without_addresses() {
  local report="$1" address count leaks=""
  shift
  for address in "$@"; do
    [[ -n "$address" ]] || continue
    count="$(grep -c -F -w -e "$address" -- "$report" || true)"
    ((count == 0)) || leaks+=" $address($count)"
  done
  [[ -z "$leaks" ]] || fail "the diagnostics report holds the runner's addresses:$leaks"
}

# Fails unless the report is a diagnostics report whose filtered log lines of
# each listed service are not empty:
#   report_has_service_logs <report> <service id>...
report_has_service_logs() {
  local report="$1"
  shift
  node -e '
    const fs = require("node:fs");
    const [file, ...ids] = process.argv.slice(1);
    const report = JSON.parse(fs.readFileSync(file, "utf8"));
    if (report.format !== "openmapx-diagnostics") {
      console.error("the file is not a diagnostics report");
      process.exit(1);
    }
    const empty = ids.filter((id) => {
      const lines = report.logs?.services?.[id];
      return !Array.isArray(lines) || lines.length === 0;
    });
    if (empty.length > 0) {
      console.error(`the report holds no log lines of ${empty.join(", ")}`);
      process.exit(1);
    }
  ' "$report" "$@" || fail "the diagnostics report lacks the stopped services' logs"
}

# Writes the operations case's Docker configuration with a credential that no
# registry accepts, for ghcr.io and for the registry of each listed image:
#   plant_registry_credential <image reference per line>
plant_registry_credential() {
  local config
  config="$(node -e '
    const images = process.argv[1].split("\n").map((line) => line.trim()).filter(Boolean);
    const registry = (image) => {
      const first = image.split("/")[0];
      const named = image.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
      return named ? first : "https://index.docker.io/v1/";
    };
    const auth = Buffer.from("openmapx-smoke:not-a-valid-token").toString("base64");
    const auths = {};
    for (const host of ["ghcr.io", ...images.map(registry)]) auths[host] = { auth };
    console.log(JSON.stringify({ auths }));
  ' "$1")" || fail "could not write the invalid registry credential"
  (umask 077 && printf '%s\n' "$config" >"$operations_docker_config/config.json.new" &&
    mv "$operations_docker_config/config.json.new" "$operations_docker_config/config.json")
}

# Fails unless the pulled references are exactly the listed images, compared
# by repository, since Docker may name a pull by tag or by digest:
#   assert_only_pulled <image reference per line> <pulled reference per line>
assert_only_pulled() {
  node -e '
    const lines = (text) => text.split("\n").map((line) => line.trim()).filter(Boolean);
    const repository = (reference) => {
      let name = reference.split("@")[0];
      if (name.lastIndexOf(":") > name.lastIndexOf("/")) name = name.slice(0, name.lastIndexOf(":"));
      return name.replace(/^docker\.io\//, "").replace(/^library\//, "");
    };
    const expected = new Set(lines(process.argv[1]).map(repository));
    const pulled = lines(process.argv[2]);
    const pulledRepositories = new Set(pulled.map(repository));
    const unexpected = pulled.filter((reference) => !expected.has(repository(reference)));
    const missing = [...expected].filter((name) => !pulledRepositories.has(name));
    if (unexpected.length > 0) console.error(`pulled besides the extension: ${unexpected.join(", ")}`);
    if (missing.length > 0) console.error(`not pulled: ${missing.join(", ")}`);
    process.exit(unexpected.length > 0 || missing.length > 0 ? 1 : 0);
  ' "$1" "$2" || fail "the pulls after the invalid credential was planted are not the extension's alone"
}

# Every container of the project logs with Docker's local driver, and docker
# logs reads it.
operations_log_driver() {
  step "Check that every container logs with the local driver"
  local containers container line
  containers="$(project_containers)" || fail "docker ps could not list the project's containers"
  [[ -n "$containers" ]] || fail "the project has no containers"
  while IFS= read -r container; do
    [[ -n "$container" ]] || continue
    line="$(docker inspect --format '{{.Name}} {{.HostConfig.LogConfig.Type}}' "$container")" ||
      fail "docker inspect could not read the log driver of $container"
    [[ "${line##* }" == local ]] || fail "container ${line% *} logs with ${line##* }, not local"
  done <<<"$containers"
  docker logs --tail 1 openmapx-api >/dev/null 2>&1 || fail "docker logs cannot read openmapx-api"
}

operations_storage() {
  step "Publish host status and read the storage figures"
  openmapx services recover-due || fail "host status publication failed"
  local deadline=$((SECONDS + 120)) body=""
  until body="$(admin_api GET /api/admin/system/storage 2>/dev/null)" &&
    storage_has_figures "$body" 2>/dev/null; do
    if ((SECONDS >= deadline)); then
      [[ -z "$body" ]] || storage_has_figures "$body" || true
      fail "GET /api/admin/system/storage gave no figures within 120s"
    fi
    sleep 5
  done
}

# A core service stopped outside OpenMapX raises service-stopped once: an API
# restart keeps the item and queues no second notification, and starting the
# service clears it. The webhook names a port nothing listens on, so the item
# queues a webhook notification beside the email one.
operations_stopped_service() {
  step "Notice a core service stopped outside OpenMapX"
  local key="service-stopped:web" body raised count
  body="$(admin_api PATCH /api/admin/settings '{"operations.notifyWebhookUrl":"http://127.0.0.1:9/hook"}')" ||
    fail "the notification webhook could not be set"
  BODY="$body" node -e '
    const setting = JSON.parse(process.env.BODY).groups
      .flatMap((group) => group.settings)
      .find((entry) => entry.key === "operations.notifyWebhookUrl");
    process.exit(setting?.source === "database" ? 0 : 1);
  ' || fail "the notification webhook was not stored"
  docker stop openmapx-web >/dev/null || fail "docker stop openmapx-web failed"
  openmapx services recover-due
  wait_for_attention present "$key" 180
  raised="$(attention_field "$key" raisedAt)"
  count="$(notification_rows "$key")"
  [[ "$count" == 2 ]] || fail "expected an email and a webhook notification of $key, found $count"

  step "Restart the API and keep the item"
  docker restart openmapx-api >/dev/null || fail "docker restart openmapx-api failed"
  wait_services_healthy api
  # Two sweeps of the restarted API.
  sleep 150
  local raised_after count_after
  raised_after="$(attention_field "$key" raisedAt)"
  count_after="$(notification_rows "$key")"
  [[ "$raised_after" == "$raised" ]] ||
    fail "$key was not kept as it was across the API restart (raisedAt $raised, then $raised_after)"
  [[ "$count_after" == "$count" ]] ||
    fail "the API restart queued another notification of $key ($count rows, then $count_after)"

  step "Start the service and clear the item"
  docker start openmapx-web >/dev/null || fail "docker start openmapx-web failed"
  openmapx services recover-due
  wait_for_attention absent "$key" 180
  admin_api PATCH /api/admin/settings '{"operations.notifyWebhookUrl":""}' >/dev/null ||
    fail "the notification webhook could not be cleared"
}

# Plants personal data and secrets where the report collects (a user's name in
# the database, which the report never copies; a pino line in data-manager and
# plain lines in web, both then stopped so their logs are included), creates
# the report, and requires the filter to keep useful lines and drop every
# planted or identifying value.
operations_report() {
  step "Plant personal data and secrets"
  local planted_email="smoke-planted@openmapx.org" planted_password address addresses=()
  read -r planted_password < <(openssl rand -hex 24) || fail "could not generate a password"
  curl --silent --show-error --insecure --fail --max-time 30 \
    --header "content-type: application/json" --header "origin: https://localhost" \
    --data @- "https://localhost/api/auth/sign-up/email" >/dev/null \
    <<<"{\"email\":\"$planted_email\",\"password\":\"$planted_password\",\"name\":\"Smoke Planted Person\"}" ||
    fail "the planted user could not sign up"
  docker exec openmapx-data-manager sh -c 'printf "%s\n" "{\"level\":40,\"time\":$(date +%s000),\"msg\":\"connecting to postgres://smoke:PlantedPw1@db/x from 48.137154,11.576124\",\"req\":{\"url\":\"/search?q=zzsmokeplanted\"}}" > /proc/1/fd/1' ||
    fail "could not write the planted line to the data-manager log"
  # The smoke runs with DOMAIN=localhost, which has no parent domain, so a host
  # below the domain is planted; the parent-domain rule is not covered here.
  docker exec openmapx-web sh -c 'printf "%s\n" "GET /api/search?q=zzsmokeplanted 200" "connect postgres://smoke:PlantedPw1@db/x at 48.137154;11.576124" "upstream smoke-host.localhost did not answer" > /proc/1/fd/1' ||
    fail "could not write the planted lines to the web log"
  assert_log_contains openmapx-data-manager PlantedPw1
  assert_log_contains openmapx-web zzsmokeplanted
  assert_log_contains openmapx-web smoke-host.localhost
  docker stop openmapx-data-manager openmapx-web >/dev/null || fail "could not stop data-manager and web"
  openmapx services recover-due
  wait_services_stopped_in_api 60 data-manager web

  step "Create the diagnostics report"
  admin_cli system diagnostics --out "$work/online.json" || fail "openmapx system diagnostics failed"
  assert_report_clean "$work/online.json" "$admin_email" "$planted_email" "$domain" "Smoke Planted Person"
  openmapx system diagnostics --offline --out "$work/report.json" || fail "offline diagnostics failed"
  report_has_service_logs "$work/report.json" data-manager web
  assert_report_clean "$work/report.json" "$admin_email" "$planted_email" "$domain" \
    zzsmokeplanted "Smoke Planted Person" 48.137154 PlantedPw1 smoke-host
  read -r -a addresses < <(hostname -I) || fail "hostname -I could not list the runner's addresses"
  ((${#addresses[@]} > 0)) || fail "hostname -I listed no address"
  assert_report_without_addresses "$work/report.json" "${addresses[@]}"

  docker start openmapx-data-manager openmapx-web >/dev/null || fail "could not start data-manager and web"
  wait_services_healthy data-manager web
}

# With an invalid registry credential in the host's Docker configuration, an
# extension install pulls the extension's images without credentials, and
# nothing else. The extension is installed once to learn its images, which are
# then removed so the measured install has to pull them.
#   operations_anonymous_pull <catalogue id or manifest URL>
operations_anonymous_pull() {
  local ext="$1" service container line pairs="" images="" image id since pulled
  step "Install the extension to learn its images"
  install_case_extension --allow-stateless "$ext" \
    ${store_extension_setting_args[@]+"${store_extension_setting_args[@]}"}
  step "Read the images of the extension's services"
  for service in ${extension_services[@]+"${extension_services[@]}"}; do
    container="$(service_containers "$service" | head -1)"
    [[ -n "$container" ]] || fail "service $service has no container"
    line="$(docker inspect --format '{{.Config.Image}} {{.Image}}' "$container")" ||
      fail "docker inspect could not read the image of $service"
    pairs+="$line"$'\n'
  done

  step "Remove the extension and its images"
  openmapx ext remove "$extension_id"
  openmapx ext purge "$extension_id" --yes
  # An image another container still uses (one a built-in service shares)
  # stays, and is then not expected to be pulled.
  while read -r image id; do
    [[ -n "$id" ]] || continue
    if [[ -n "$(docker ps --all --quiet --filter "ancestor=$id")" ]]; then
      echo "Keeping $image: another container uses it"
      continue
    fi
    if docker image inspect "$id" >/dev/null 2>&1; then
      docker image rm --force "$id" >/dev/null || fail "could not remove the image $id"
    fi
    images+="$image"$'\n'
  done < <(printf '%s' "$pairs" | sort -u)
  if [[ -z "$images" ]]; then
    echo "Skipping the anonymous pull: extension $extension_id has no image of its own to pull"
    (umask 077 && printf '{}\n' >"$operations_docker_config/config.json")
    return 0
  fi

  step "Install the extension with an invalid registry credential planted"
  plant_registry_credential "$images"
  since="$(date +%s)"
  install_case_extension --allow-stateless "$ext" \
    ${store_extension_setting_args[@]+"${store_extension_setting_args[@]}"}
  step "Compare the pulls with the extension's images"
  pulled="$(docker events --since "$since" --until "$(date +%s)" --filter type=image \
    --filter event=pull --format '{{.Actor.ID}}')" || fail "docker events could not list the pulls"
  assert_only_pulled "$images" "$pulled"

  step "Remove the extension and restore the empty Docker configuration"
  openmapx ext remove "$extension_id"
  openmapx ext purge "$extension_id" --yes
  (umask 077 && printf '{}\n' >"$operations_docker_config/config.json")
}

# The operations features on the stack case_install left running.
case_operations() {
  step "Case: operations"
  [[ -s "$cookie_file" ]] || create_admin_session
  operations_log_driver
  operations_storage
  operations_stopped_service
  operations_report
  if [[ -n "${INSTALL_SMOKE_STORE_EXTENSION:-}" ]]; then
    operations_anonymous_pull "$INSTALL_SMOKE_STORE_EXTENSION"
  fi
}

# Nothing is cleaned up until the preconditions pass: they exist to keep this
# script away from a deployment it did not create, so a refusal must not run
# the cleanup that deletes one.
main() {
  step "Check preconditions"
  local tool
  for tool in docker node openssl pnpm curl awk; do
    command -v "$tool" >/dev/null || fail "$tool is required"
  done
  docker info >/dev/null 2>&1 || fail "the Docker daemon is not reachable"
  require_fresh_project

  work="$(mktemp -d)"
  trap on_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  build_images
  pull_third_party_images
  if [[ "${INSTALL_SMOKE_OPERATIONS:-}" == "1" ]]; then
    prepare_operations_docker_config
    export DOCKER_CONFIG="$operations_docker_config"
  fi
  case_install
  if [[ -n "${INSTALL_SMOKE_STORE_EXTENSION:-}" ]]; then
    case_store_extension
  fi
  if [[ -n "${INSTALL_SMOKE_LIFECYCLE_EXTENSION:-}" && "$INSTALL_SMOKE_LIFECYCLE_EXTENSION" != "${INSTALL_SMOKE_STORE_EXTENSION:-}" ]]; then
    case_extension_lifecycle
  fi
  if [[ "${INSTALL_SMOKE_OPERATIONS:-}" == "1" ]]; then
    case_operations
  fi
  case_retry_after_failed_start

  step "Done"
  echo "Install smoke check passed"
}

# Sourcing the file defines the functions without running anything.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
