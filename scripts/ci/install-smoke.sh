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
# where infra/docker/.env or that project already exists. Run it on a Linux host
# with Docker Engine; building the web image needs about 8 GiB of memory.
#
# INSTALL_SMOKE_SKIP_BUILD=1 reuses images already tagged as the manifests name
# them. INSTALL_SMOKE_TIMEOUT_SECONDS bounds each wait (default 600).
# INSTALL_SMOKE_LIFECYCLE_EXTENSION names an extension to install on the first
# project and take through disable, enable, uninstall and data removal; empty
# or unset skips that case.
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
cookie_file=""
blocker="openmapx-install-smoke-port-80-$$"
current_step="starting"

# First-party image of each service, as the manifests name it; the five
# services whose images this checkout builds.
built_services=(api web ops-agent data-manager transitous-runner)
# The default selection and its dependencies.
expected_services=(traefik well-known api web postgis redis data-manager ops-agent transitous-runner)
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
    ops-agent) echo apps/ops-agent/Dockerfile ;;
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

project_containers() {
  docker ps --all --quiet --filter "label=com.docker.compose.project=$project"
}

# Removes the project's containers, networks and volumes, then the generated
# files under infra/docker. A file a container created as root needs sudo.
reset_project() {
  docker rm --force "$blocker" >/dev/null 2>&1 || true
  project_containers | xargs -r docker rm --force --volumes >/dev/null 2>&1 || true
  docker network ls --quiet --filter "label=com.docker.compose.project=$project" |
    xargs -r docker network rm >/dev/null 2>&1 || true
  docker volume ls --quiet --filter "label=com.docker.compose.project=$project" |
    xargs -r docker volume rm >/dev/null 2>&1 || true
  local generated
  while IFS= read -r generated; do
    [[ -n "$generated" ]] || continue
    remove_generated "$generated"
  done < <(git ls-files --others --ignored --exclude-standard --directory -- "$infra")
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
  if [[ -n "${extension_id:-}" ]]; then
    echo "--- extension containers ($extension_id) ---" >&2
    docker ps --all --filter "label=org.openmapx.extension=$extension_id" \
      --format 'table {{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}' >&2 || true
  fi
  if [[ -n "${INSTALL_SMOKE_LIFECYCLE_EXTENSION:-}" ]]; then
    echo "--- extension images ---" >&2
    docker images --digests --format 'table {{.Repository}}\t{{.Tag}}\t{{.Digest}}\t{{.ID}}' 2>/dev/null |
      grep -iE 'REPOSITORY|openconditions' >&2 || true
  fi
  if [[ -f "$env_file" ]] && command -v pnpm >/dev/null 2>&1; then
    echo "--- control status ---" >&2
    openmapx control status >&2 2>&1 || true
  fi
  local container name service
  while IFS= read -r container; do
    [[ -n "$container" ]] || continue
    name="$(docker inspect --format '{{.Name}}' "$container" 2>/dev/null || echo "$container")"
    service="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$container" 2>/dev/null || true)"
    if [[ "$service" == "ops-agent" || "$service" == "api" ]]; then
      echo "--- last 200 log lines of $name ---" >&2
      docker logs --timestamps --tail 200 "$container" >&2 2>&1 || true
    else
      echo "--- last 40 log lines of $name ---" >&2
      docker logs --tail 40 "$container" >&2 2>&1 || true
    fi
  done < <(project_containers)
}

on_exit() {
  local status=$?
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
  pnpm --silent openmapx "$@"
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
  local jar="$work/cookies"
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

# Prints non-secret state fields and the last 50 event log lines of an
# application job when wait_for_job observes failure, cancellation or timeout.
print_job_diagnostics() {
  local id="$1" body="${2:-}" events=""
  if [[ -n "$body" ]]; then
    echo "--- job $id state ---" >&2
    BODY="$body" node -e '
      const job = JSON.parse(process.env.BODY);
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
          ? { state: obs.state ?? null, reason: obs.reason ?? null, nextCheckAt: obs.nextCheckAt ?? null }
          : null,
      };
      console.log(JSON.stringify(summary, null, 2));
    ' >&2 2>/dev/null || true
  fi
  echo "--- last 50 job event log lines ($id) ---" >&2
  # The events route is an SSE stream: a terminal job closes after snapshot+end,
  # while a still-running job stays open, so bound the read time and keep any
  # events received before curl exits on timeout.
  events="$(curl --silent --show-error --insecure --no-buffer --max-time 5 \
    --header @<(printf 'cookie: ' && cat "$cookie_file") --header "origin: https://localhost" \
    "https://localhost/api/admin/jobs/$id/events?source=application" 2>/dev/null || true)"
  EVENTS="$events" BODY="$body" node -e '
    const lines = [];
    const seen = new Set();
    const pushLog = (entry) => {
      if (!entry || typeof entry !== "object") return;
      const seq = entry.seq ?? "";
      const key = `${seq}:${entry.stream ?? ""}:${entry.line ?? ""}`;
      if (seen.has(key)) return;
      seen.add(key);
      lines.push(`[${seq}] [${entry.stream ?? "stdout"}] ${String(entry.line ?? "")}`);
    };
    let eventName = "";
    for (const rawLine of (process.env.EVENTS || "").split(/\r?\n/)) {
      if (rawLine.startsWith("event:")) {
        eventName = rawLine.slice(6).trim();
      } else if (rawLine.startsWith("data:")) {
        try {
          const parsed = JSON.parse(rawLine.slice(5).trim());
          if (eventName === "snapshot" && Array.isArray(parsed?.job?.logs)) {
            for (const entry of parsed.job.logs) pushLog(entry);
          } else if (eventName === "log") {
            pushLog(parsed);
          }
        } catch {}
      }
    }
    if (lines.length === 0 && process.env.BODY) {
      try {
        const job = JSON.parse(process.env.BODY);
        if (Array.isArray(job?.logs)) for (const entry of job.logs) pushLog(entry);
      } catch {}
    }
    for (const line of lines.slice(-50)) console.log(line);
  ' >&2 2>/dev/null || true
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
      if ((code == 0)) && state="$(BODY="$body" node -e '
        const job = JSON.parse(process.env.BODY);
        if (typeof job.status !== "string") process.exit(1);
        const error = typeof job.error === "string" ? job.error.replace(/\s+/g, " ").slice(0, 300) : "";
        console.log(`${job.type ?? "unknown"}\t${job.status}\t${error}`);
      ' 2>/dev/null)"; then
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
  output="$(admin_cli ext preview "$1" 2>&1)" || {
    printf '%s\n' "$output" >&2
    fail "ext preview failed"
  }
  printf '%s\n' "$output" >&2
  fingerprint="$(grep -oE '[Cc]onfirmation"?: "?[a-f0-9]{64}' <<<"$output" | head -1 | grep -oE '[a-f0-9]{64}$')" ||
    fail "ext preview printed no confirmation"
  echo "$fingerprint"
}

# Queues an extension install with the caller's options unchanged and waits for
# its job:
#   install_extension <catalogue id or manifest URL> [<install option>...]
install_extension() {
  local output job
  output="$(admin_cli ext install "$@" 2>&1)" || {
    printf '%s\n' "$output" >&2
    fail "ext install failed"
  }
  printf '%s\n' "$output"
  job="$(sed -nE 's/.*Install queued \(job ([^)]+)\).*/\1/p' <<<"$output" | head -1)"
  [[ -n "$job" ]] || fail "ext install printed no job id"
  wait_for_job "$job"
}

# Runs an extension command that queues a job, and waits for that job:
#   extension_job extensions <command> <argument>...
extension_job() {
  local output job
  output="$(admin_cli "$@" 2>&1)" || {
    printf '%s\n' "$output" >&2
    fail "$1 $2 failed"
  }
  printf '%s\n' "$output"
  job="$(sed -nE 's/.*queued \(job ([^)]+)\).*/\1/p' <<<"$output" | head -1)"
  [[ -n "$job" ]] || fail "$1 $2 printed no job id"
  wait_for_job "$job"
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

# Prints the ids of an installed extension's services, one per line.
extension_service_ids() {
  local body
  body="$(admin_api GET /api/admin/extensions/installed)" ||
    fail "the installed extensions could not be listed"
  BODY="$body" node -e '
    const found = JSON.parse(process.env.BODY).extensions.find((entry) => entry.id === process.argv[1]);
    for (const component of found?.components ?? [])
      if (component.kind === "service") console.log(component.componentId);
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
# extension's label, which the agent gives every volume of its services.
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
#   install_case_extension <catalogue id or manifest URL>
extension_id=""
extension_services=()
extension_volumes_installed=""
install_case_extension() {
  local ext="$1" confirmation ids service
  step "Install the extension"
  confirmation="$(extension_confirmation "$ext")" || fail "the extension has no confirmation"
  # The install reviews the extension again, and the API admits one review in
  # 30 seconds.
  sleep 31
  install_extension "$ext" --confirmation "$confirmation"
  ids="$(installed_extension_ids)"
  [[ -n "$ids" && "$ids" != *$'\n'* ]] || fail "expected exactly one installed extension, got: ${ids:-none}"
  extension_id="$ids"
  extension_services=()
  while IFS= read -r service; do
    [[ -z "$service" ]] || extension_services+=("$service")
  done < <(extension_service_ids "$extension_id")
  ((${#extension_services[@]} > 0)) || fail "extension $extension_id has no service"
  assert_services_healthy "${extension_services[@]}"
  extension_volumes_installed="$(extension_volumes "$extension_id")"
  [[ -n "$extension_volumes_installed" ]] || fail "extension $extension_id has no volume"
}

# Fails unless the extension's volumes are the ones it had after its install.
assert_extension_volumes_kept() {
  [[ "$(extension_volumes "$extension_id")" == "$extension_volumes_installed" ]] ||
    fail "the volumes of $extension_id changed: $(extension_volumes "$extension_id" | tr '\n' ' ')"
}

manifest_image() {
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

docker_socket_gid() {
  stat -c %g /var/run/docker.sock 2>/dev/null || stat -f %g /var/run/docker.sock
}

# Pulled up front so the start steps stay readable and a slow registry does not
# count against their waits.
pull_third_party_images() {
  step "Pull the third-party images"
  local service
  for service in postgis redis traefik well-known; do
    docker pull --quiet "$(manifest_image "$service")" >/dev/null
  done
}

build_images() {
  local service image
  for service in "${built_services[@]}"; do
    image="$(manifest_image "$service")"
    if [[ -n "${INSTALL_SMOKE_SKIP_BUILD:-}" ]]; then
      docker image inspect "$image" >/dev/null 2>&1 || fail "image $image is not available locally"
      continue
    fi
    step "Build $image"
    docker build --file "$(dockerfile_of "$service")" --tag "$image" .
  done
}

# Documented steps 1 and 2: protect the checkout, then write an env file from
# the template with fresh random secrets. Nothing here is printed.
configure_environment() {
  step "Install dependencies and write the environment"
  pnpm install --frozen-lockfile
  chmod go-w . infra "$infra" "$infra/secrets"
  cp "$infra/.env.example" "$env_file"
  chmod 600 "$env_file"
  set_env DOMAIN localhost
  set_env ACME_EMAIL install-smoke@openmapx.org
  set_env_secret POSTGRES_PASSWORD
  set_env_secret BETTER_AUTH_SECRET
  set_env OPENMAPX_HOST_DIR "$root"
  set_env DOCKER_GID "$(docker_socket_gid)"
  set_env TRANSITOUS_COUNTRIES de
  set_env TRANSITOUS_SYNC_CRON disabled
  set_env NOTABLE_PLACES_REFRESH_CRON off
  set_env OPENMAPX_RELEASE local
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
# assertion reads its output as well as its status.
assert_check_clean() {
  step "Check the deployment with openmapx check"
  local status=0
  logged check openmapx check --no-probe || status=$?
  ((status == 0)) || fail "openmapx check exited with $status"
  if grep -q '✗' "$work/check.log"; then
    echo "--- problems reported by openmapx check ---" >&2
    grep '✗' "$work/check.log" >&2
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

# The operations agent mounts only what its manifest declares, infra/docker
# and directories below it: no mount's source or destination is the checkout.
assert_agent_without_checkout() {
  step "Check the operations agent does not mount the checkout"
  local physical containers container mounts source destination path
  physical="$(cd "$root" && pwd -P)"
  containers="$(docker ps --quiet --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=ops-agent")" ||
    fail "docker ps could not list the ops-agent containers"
  [[ -n "$containers" ]] || fail "no ops-agent container is running"
  while IFS= read -r container; do
    [[ -n "$container" ]] || continue
    # Captured first: a failing inspect must fail the check, not read as no mounts.
    mounts="$(docker inspect --format '{{range .Mounts}}{{.Source}}{{"\t"}}{{.Destination}}{{"\n"}}{{end}}' "$container")" ||
      fail "docker inspect could not read the mounts of ops-agent container $container"
    while IFS=$'\t' read -r source destination; do
      [[ -n "$source$destination" ]] || continue
      for path in "$source" "$destination"; do
        if [[ "$path" == "$root" || "$path" == "$physical" ]]; then
          fail "the ops-agent container mounts the checkout: $source -> $destination"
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
  logged start openmapx services start postgis redis traefik api data-manager ||
    fail "services start failed"
  logged status openmapx services status || fail "services status failed"
  assert_data_manager_status
}

case_install() {
  step "Case: fresh install"
  reset_project
  configure_environment
  render_stack
  start_infrastructure
  assert_check_clean
  step "Bring up the full stack"
  logged up openmapx compose up || fail "compose up failed"
  assert_stack_healthy
  assert_agent_without_checkout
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
  if logged blocked openmapx services start postgis redis traefik api data-manager; then
    fail "services start succeeded although port 80 was taken"
  fi
  grep -qiE 'already allocated|address already in use' "$work/blocked.log" ||
    fail "the start failed, but not because port 80 was taken"
  step "Free port 80 and retry"
  docker rm --force "$blocker" >/dev/null
  start_infrastructure
  assert_check_clean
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
  install_case_extension "$ext"

  step "Disable the extension"
  extension_job extensions disable "$extension_id"
  assert_services_removed "${extension_services[@]}"
  assert_extension_volumes_kept
  [[ "$(installed_extension_field "$extension_id" enabled)" == false ]] ||
    fail "the installed list does not report $extension_id as disabled"

  step "Enable the extension"
  extension_job extensions enable "$extension_id"
  assert_services_healthy "${extension_services[@]}"
  [[ "$(installed_extension_field "$extension_id" enabled)" == true ]] ||
    fail "the installed list does not report $extension_id as enabled"

  step "Uninstall the extension and keep its data"
  extension_job extensions remove "$extension_id" --keep-data
  [[ "$(installed_extension_field "$extension_id" enabled)" == absent ]] ||
    fail "$extension_id is still installed"
  assert_services_removed "${extension_services[@]}"
  retains_extension_data "$extension_id" || fail "the kept data of $extension_id is not listed"
  assert_extension_volumes_kept

  step "Remove the kept data"
  extension_job extensions purge "$extension_id" --yes
  [[ -z "$(extension_volumes "$extension_id")" ]] || fail "a volume of $extension_id is left"
  ! retains_extension_data "$extension_id" || fail "data of $extension_id is still listed as kept"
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
  [[ ! -e "$env_file" ]] || fail "$env_file already exists; this check only runs on a fresh checkout"
  [[ -z "$(project_containers)" ]] || fail "the compose project '$project' already has containers"
  [[ -z "$(docker volume ls --quiet --filter "label=com.docker.compose.project=$project")" ]] ||
    fail "the compose project '$project' already has volumes; the check would delete them"

  work="$(mktemp -d)"
  trap on_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  build_images
  pull_third_party_images
  case_install
  if [[ -n "${INSTALL_SMOKE_LIFECYCLE_EXTENSION:-}" ]]; then
    case_extension_lifecycle
  fi
  case_retry_after_failed_start

  step "Done"
  echo "Install smoke check passed"
}

# Sourcing the file defines the functions without running anything.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
