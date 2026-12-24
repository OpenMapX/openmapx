#!/usr/bin/env bash
# OpenMapX postgis entrypoint wrapper.
#
# Postgres only consumes POSTGRES_PASSWORD on first init: once the volume has
# a populated data dir, the password baked into pg_authid is authoritative
# and any change to POSTGRES_PASSWORD in `.env` silently does nothing. That's
# a sharp footgun — operators rotate the secret, restart the stack, and
# API auth fails with no obvious cause.
#
# This wrapper runs the upstream postgres entrypoint in the background, waits
# for it to accept connections via the local Unix-socket trust rule, and
# rewrites the superuser password from the env on every start. The ALTER is
# idempotent in effect: matching passwords produce a small WAL write and no
# observable change.
set -euo pipefail

PG_USER="${POSTGRES_USER:-postgres}"
# Sentinel file the healthcheck looks for. Postgres starts accepting TCP
# connections a moment before the ALTER USER below runs, so without this
# gate dependent containers (the API) can race in, hit the still-stale
# password, and crash-loop until they retry past the window. The sentinel
# is recreated on every container start so a stale one from a previous
# instance doesn't fool the healthcheck.
SYNC_SENTINEL="/var/run/postgresql/openmapx-password-synced"
rm -f "$SYNC_SENTINEL"

SHUTDOWN_SIGNAL=""
WAIT_INTERRUPTED=0
PG_SIGNAL_FORWARDED=0

# Request graceful shutdown once, and cancel any initialization command.
# Subsequent signals still interrupt Bash's wait, but must not escalate postgres.
forward_signal() {
  local sig="$1"
  WAIT_INTERRUPTED=1
  if [ -z "$SHUTDOWN_SIGNAL" ]; then
    SHUTDOWN_SIGNAL="$sig"
  fi
  if [ "$PG_SIGNAL_FORWARDED" -eq 0 ] && [ -n "${PG_PID:-}" ]; then
    PG_SIGNAL_FORWARDED=1
    kill "-$SHUTDOWN_SIGNAL" "$PG_PID" 2>/dev/null || true
  fi
  if [ -n "${INIT_PID:-}" ]; then
    kill -TERM "$INIT_PID" 2>/dev/null || true
  fi
}
trap 'forward_signal TERM' TERM
trap 'forward_signal INT'  INT

# A trapped signal makes wait return 128 + signal before the child exits.
# Retry only interrupted waits; ordinary child exits 130/143 remain authoritative.
wait_for_child() {
  local pid="$1" status
  while true; do
    WAIT_INTERRUPTED=0
    if wait "$pid"; then
      status=0
    else
      status=$?
    fi
    if [ "$WAIT_INTERRUPTED" -eq 0 ]; then
      return "$status"
    fi
  done
}

finish_shutdown() {
  local status=0
  wait_for_child "$PG_PID" || status=$?
  exit "$status"
}

run_initialization_command() {
  local status=0
  if [ -n "$SHUTDOWN_SIGNAL" ]; then
    finish_shutdown
  fi
  "$@" <&0 &
  INIT_PID=$!
  if [ -n "$SHUTDOWN_SIGNAL" ]; then
    forward_signal "$SHUTDOWN_SIGNAL"
  fi
  wait_for_child "$INIT_PID" || status=$?
  unset INIT_PID
  if [ -n "$SHUTDOWN_SIGNAL" ]; then
    finish_shutdown
  fi
  return "$status"
}

# Size the buffer pool and the planner's cache estimate from the container's
# memory limit (POSTGIS_MEMORY): a quarter for shared buffers, three quarters
# for the cache estimate. Postgres's own defaults (128MB, 4GB) ignore the
# limit, and a buffer pool that small sends a busy database to disk for
# every page. Without a limit the defaults stand: the host is shared.
# POSTGIS_SHARED_BUFFERS replaces the quarter, for a write-heavy database
# whose changing pages outgrow it; POSTGIS_WORK_MEM sets the memory a sort
# or hash may use before it spills to temporary files.
for size in "${POSTGIS_SHARED_BUFFERS:-}" "${POSTGIS_WORK_MEM:-}"; do
  if [ -n "$size" ] && [[ ! "$size" =~ ^[1-9][0-9]*(kB|MB|GB)$ ]]; then
    echo "[openmapx-postgis] memory sizes must be a whole number of kB, MB or GB" >&2
    exit 1
  fi
done
if [ "${1:-}" = "postgres" ]; then
  limit=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || true)
  host_kb=$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)
  if [[ "$limit" =~ ^[0-9]+$ ]] && [ $((limit / 1024)) -lt "$host_kb" ]; then
    mb=$((limit / 1024 / 1024))
    set -- "$@" -c "shared_buffers=${POSTGIS_SHARED_BUFFERS:-$((mb / 4))MB}" -c "effective_cache_size=$((mb * 3 / 4))MB"
  elif [ -n "${POSTGIS_SHARED_BUFFERS:-}" ]; then
    set -- "$@" -c "shared_buffers=$POSTGIS_SHARED_BUFFERS"
  fi
  if [ -n "${POSTGIS_WORK_MEM:-}" ]; then
    set -- "$@" -c "work_mem=$POSTGIS_WORK_MEM"
  fi
fi

# Resolve the effective preload list through postgres itself, including command
# overrides and postgresql.auto.conf. Never guess on an uninitialized data dir.
for flag in "${POSTGIS_DIAGNOSTICS:-false}" "${POSTGIS_TRACK_IO_TIMING:-false}"; do
  case "$flag" in
    true|false) ;;
    *) echo "[openmapx-postgis] diagnostics flags must be true or false" >&2; exit 1 ;;
  esac
done
if [ "${1:-}" = "postgres" ]; then
  if [ "${POSTGIS_DIAGNOSTICS:-false}" = "true" ]; then
    if [ "$EUID" -eq 0 ]; then
      preload=$(gosu postgres "$@" -C shared_preload_libraries 2>/dev/null) || {
        echo "[openmapx-postgis] cannot resolve preloads; initialize database before diagnostics opt-in" >&2
        exit 1
      }
    else
      preload=$("$@" -C shared_preload_libraries 2>/dev/null) || {
        echo "[openmapx-postgis] cannot resolve preloads; initialize database before diagnostics opt-in" >&2
        exit 1
      }
    fi
    # Only unquoted comma-separated library names can be merged unambiguously.
    if [[ ! "$preload" =~ ^[[:space:]]*([a-zA-Z0-9_/$.-]+[[:space:]]*(,[[:space:]]*[a-zA-Z0-9_/$.-]+[[:space:]]*)*)?$ ]]; then
      echo "[openmapx-postgis] preload syntax cannot be safely merged" >&2
      exit 1
    fi
    preload=${preload//[[:space:]]/}
    case ",$preload," in
      *,pg_stat_statements,*) ;;
      *) preload="${preload:+$preload,}pg_stat_statements" ;;
    esac
    set -- "$@" -c "shared_preload_libraries=$preload" -c "pg_stat_statements.track_planning=off"
  fi
  if [ "${POSTGIS_TRACK_IO_TIMING:-false}" = "true" ]; then
    set -- "$@" -c "track_io_timing=on"
  fi
fi

# The API's and data-manager's own logins, so neither holds the superuser.
# The API owns the `public` schema and runs the migrations, which grant
# data-manager its own `data_manager` tables. The database itself stays the
# superuser's, so neither role can change settings that superuser sessions in
# it inherit. Data-manager may create schemas for the
# indexes it rebuilds; whatever it creates stays readable by the API. Both
# roles are cluster-wide, so they exist before a backup is restored into the
# database. `openmapx compose render` writes the two password files.
API_ROLE="openmapx_api"
DATA_MANAGER_ROLE="openmapx_data_manager"
TILES_ROLE="openmapx_tiles"
TILES_OWNER="openmapx_tiles_owner"
read_password_file() {
  local value escaped
  if [ -z "${1:-}" ] || [ ! -f "$1" ] || ! value=$(<"$1") || [ -z "$value" ]; then
    echo "[openmapx-postgis] $2 password file is missing; run openmapx compose render" >&2
    return 1
  fi
  escaped=${value//\'/\'\'}
  printf '%s' "$escaped"
}
ESCAPED_API_PASSWORD=$(read_password_file "${OPENMAPX_API_DB_PASSWORD_FILE:-}" "API database") || exit 1
ESCAPED_DATA_MANAGER_PASSWORD=$(read_password_file "${OPENMAPX_DATA_MANAGER_DB_PASSWORD_FILE:-}" "data-manager database") || exit 1
if [ "$ESCAPED_API_PASSWORD" = "$ESCAPED_DATA_MANAGER_PASSWORD" ]; then
  echo "[openmapx-postgis] the API and data-manager database passwords must differ" >&2
  exit 1
fi

# Background-start the upstream entrypoint with whatever args compose passed
# (typically `postgres`).
docker-entrypoint.sh "$@" &
PG_PID=$!
if [ -n "$SHUTDOWN_SIGNAL" ]; then
  forward_signal "$SHUTDOWN_SIGNAL"
  finish_shutdown
fi

# Wait for postgres to accept connections, but bail if it crashes first.
until run_initialization_command pg_isready -U "$PG_USER" -d postgres -h /var/run/postgresql -q 2>/dev/null; do
  if ! kill -0 "$PG_PID" 2>/dev/null; then
    echo "[openmapx-postgis] postgres exited before becoming ready" >&2
    wait "$PG_PID" || true
    exit 1
  fi
  run_initialization_command sleep 1
done

# Run the SQL on stdin in one transaction. On a first start the upstream
# entrypoint initialises through a temporary server, which can answer before
# it has created the database and stops while it is used; every statement
# here is idempotent, so try again until the server that stays answers.
# `log_statement=none` keeps passwords off the postgres logs. The search path
# holds only the catalogs, so no object the API's role creates in the `public`
# schema it owns can stand in for a built-in this SQL calls as the superuser.
SUPERUSER_PGOPTIONS="-c log_statement=none -c search_path=pg_catalog,pg_temp"
run_sql() {
  local db="$1" sql
  sql=$(cat)
  for _ in $(seq 30); do
    if PGOPTIONS="$SUPERUSER_PGOPTIONS" \
      run_initialization_command psql -U "$PG_USER" -d "$db" -h /var/run/postgresql \
        -v ON_ERROR_STOP=1 --no-psqlrc -q --single-transaction \
        >/dev/null 2>&1 <<<"$sql"; then
      return 0
    fi
    kill -0 "$PG_PID" 2>/dev/null || break
    run_initialization_command sleep 1
  done
  PGOPTIONS="$SUPERUSER_PGOPTIONS" \
    run_initialization_command psql -U "$PG_USER" -d "$db" -h /var/run/postgresql \
      -v ON_ERROR_STOP=1 --no-psqlrc -q --single-transaction >/dev/null <<<"$sql"
}

# Resync the superuser password from env. Embedded single quotes (the only
# character that can break out of a SQL string literal in standard-conforming
# mode) are doubled before interpolation.
if [ -n "${POSTGRES_PASSWORD:-}" ]; then
  ESCAPED_PASSWORD=${POSTGRES_PASSWORD//\'/\'\'}
  run_sql postgres <<<"ALTER USER \"${PG_USER}\" WITH PASSWORD '${ESCAPED_PASSWORD}';"
  echo "[openmapx-postgis] superuser password synced from env"
fi

APP_DB="${POSTGRES_DB:-$PG_USER}"
run_sql "$APP_DB" <<SQL
SELECT 'CREATE ROLE ${API_ROLE}' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${API_ROLE}')
\gexec
SELECT 'CREATE ROLE ${DATA_MANAGER_ROLE}' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${DATA_MANAGER_ROLE}')
\gexec
ALTER ROLE ${API_ROLE} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS LOGIN PASSWORD '${ESCAPED_API_PASSWORD}';
ALTER ROLE ${DATA_MANAGER_ROLE} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS LOGIN PASSWORD '${ESCAPED_DATA_MANAGER_PASSWORD}';
-- Each role may set defaults for its own sessions, such as read-only
-- transactions, that would break the services or a restore; only those set
-- here survive a start.
ALTER ROLE ${API_ROLE} RESET ALL;
ALTER ROLE ${DATA_MANAGER_ROLE} RESET ALL;
SELECT format('ALTER ROLE %I IN DATABASE %I RESET ALL', r, current_database())
  FROM unnest(ARRAY['${API_ROLE}', '${DATA_MANAGER_ROLE}']) r
\gexec
-- The API reads its own tables unqualified from public, which it owns, and
-- every role finds PostGIS and the other extensions in the extensions schema.
-- Data-manager names the schema of every table it uses, so it searches
-- nothing the API can write, and no function the API puts in public can
-- stand in for one data-manager calls. Without the default "\$user" entry, a
-- schema named after a role cannot shadow either.
ALTER ROLE ${API_ROLE} SET search_path = public, extensions;
ALTER ROLE ${DATA_MANAGER_ROLE} SET search_path = extensions;
-- A data-manager session left idle inside a transaction would hold its locks
-- on the tables the API reads; its long statements need no limit.
ALTER ROLE ${DATA_MANAGER_ROLE} SET idle_in_transaction_session_timeout = '10min';
SELECT format('GRANT CREATE ON DATABASE %I TO ${API_ROLE}, ${DATA_MANAGER_ROLE}', current_database())
\gexec
ALTER SCHEMA public OWNER TO ${API_ROLE};
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ${DATA_MANAGER_ROLE} GRANT USAGE ON SCHEMAS TO ${API_ROLE};
ALTER DEFAULT PRIVILEGES FOR ROLE ${DATA_MANAGER_ROLE} GRANT SELECT ON TABLES TO ${API_ROLE};
-- The extensions live in a schema only the superuser can create objects in,
-- and every role may use, installed extensions' among them. They are installed
-- here, as no other role may install one; the image's own initdb script,
-- which would put PostGIS into public, is replaced by a no-op. PostGIS
-- cannot move to another schema once installed.
-- Only the grants set here survive a start.
CREATE SCHEMA IF NOT EXISTS extensions AUTHORIZATION CURRENT_USER;
ALTER SCHEMA extensions OWNER TO CURRENT_USER;
SELECT DISTINCT format('REVOKE ALL ON SCHEMA extensions FROM %s CASCADE',
    CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END)
  FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
  WHERE n.nspname = 'extensions' AND a.grantee <> n.nspowner
\gexec
GRANT USAGE ON SCHEMA extensions TO PUBLIC;
CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS fuzzystrmatch WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;
-- An installed extension keeps its version when the image changes. Move PostGIS
-- to the version this image ships when the image has the update for it. An
-- older image, as after a rollback, has none and leaves the extension alone.
SELECT format('ALTER EXTENSION postgis UPDATE TO %L', a.default_version)
  FROM pg_extension e
  JOIN pg_available_extensions a ON a.name = e.extname
  JOIN pg_extension_update_paths('postgis') p ON p.source = e.extversion AND p.target = a.default_version
  WHERE e.extname = 'postgis' AND e.extversion <> a.default_version AND p.path IS NOT NULL
\gexec
-- Only the superuser creates large objects. Neither the platform nor
-- installed extensions use them, they are no schema object the event triggers
-- below could refuse, and a restore refuses one owned by a role that cannot
-- log in, such as the tile owner whose code the API can reach.
SELECT format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', p.oid::regprocedure)
  FROM pg_proc p
  WHERE p.pronamespace = 'pg_catalog'::regnamespace
    AND p.proname IN ('lo_create', 'lo_creat', 'lo_from_bytea', 'lo_import')
\gexec
-- Every role but the superuser works in this database only. In every other
-- database (the maintenance ones, and the copy a restore keeps when it cannot
-- drop the database it replaced) neither the guard nor the revocation above
-- applies, and an extension's role could leave objects there that no removal
-- in this one can drop, which would keep it from ever being removed. A new
-- database gets no ACL from its template, so PUBLIC may connect to each until
-- revoked here, at every start. Only PUBLIC's rights go: an explicit grant to
-- a platform role stays. The platform's roles connect here only, and the
-- superuser, who runs the backups, restores and health checks, needs no
-- grant. A template that refuses connections needs no revocation.
SELECT format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', datname)
  FROM pg_database
  WHERE datallowconn AND datname <> current_database()
\gexec
-- Code data-manager writes must never run with another role's rights. The
-- API reads its schemas, and a function, rule, trigger, policy, domain check,
-- coercion, extension or view runs as whoever's query reaches it, so
-- data-manager may create only tables, indexes, sequences and schemas. Check
-- constraints, defaults and index expressions run as whoever writes the
-- table: data-manager itself, or a restore session of the table's owner.
-- The API may install no extension: a trusted extension's script runs as the
-- superuser and finds names through the public schema, which the API owns.
-- Neither may an extension's role, tagged by its comment: it holds CREATE on
-- the database for its own schemas, which would let it install any trusted
-- extension, and creates only the schemas its tag names.
-- The tile roles create nothing: the tile owner runs whatever a tile reaches,
-- a flow tile provider's functions among them, and cannot log in to restore an
-- object of its own, which only this script gives it.
CREATE SCHEMA IF NOT EXISTS openmapx_guard;
REVOKE ALL ON SCHEMA openmapx_guard FROM PUBLIC;
CREATE OR REPLACE FUNCTION openmapx_guard.refuse_code()
  RETURNS event_trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
AS \$\$
BEGIN
  -- The same list guards each command inside a CREATE SCHEMA in check_ddl.
  IF (current_user = '${DATA_MANAGER_ROLE}' AND tg_tag NOT IN (
      'CREATE SCHEMA', 'ALTER SCHEMA', 'DROP SCHEMA',
      'CREATE TABLE', 'CREATE TABLE AS', 'ALTER TABLE', 'DROP TABLE',
      'CREATE INDEX', 'ALTER INDEX', 'DROP INDEX',
      'CREATE SEQUENCE', 'ALTER SEQUENCE', 'DROP SEQUENCE'))
    OR (current_user = '${API_ROLE}' AND tg_tag IN ('CREATE EXTENSION', 'ALTER EXTENSION'))
    OR (tg_tag IN ('CREATE EXTENSION', 'ALTER EXTENSION') AND pg_catalog.shobj_description(
          (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user), 'pg_authid') LIKE 'openmapx:extension=%')
    OR current_user IN ('${TILES_ROLE}', '${TILES_OWNER}')
  THEN
    RAISE EXCEPTION '% may not run %', current_user, tg_tag USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
\$\$;
CREATE OR REPLACE FUNCTION openmapx_guard.check_ddl()
  RETURNS event_trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
AS \$\$
DECLARE
  data_manager_schemas constant text := '^((osm_search|notable_places|overture_places)(__staging|__previous)?|ambient_places|overture_embeddings)\$';
  api_schemas constant text := '^(data_manager|drizzle|ext_[a-z0-9_]{1,48})\$';
  command record;
  extension_tag text;
BEGIN
  FOR command IN SELECT object_type, object_identity, command_tag FROM pg_event_trigger_ddl_commands() LOOP
    -- CREATE SCHEMA can include commands that share its top-level trigger tag.
    -- The same list as refuse_code's.
    IF current_user = '${DATA_MANAGER_ROLE}' AND command.command_tag NOT IN (
        'CREATE SCHEMA', 'ALTER SCHEMA', 'DROP SCHEMA',
        'CREATE TABLE', 'CREATE TABLE AS', 'ALTER TABLE', 'DROP TABLE',
        'CREATE INDEX', 'ALTER INDEX', 'DROP INDEX',
        'CREATE SEQUENCE', 'ALTER SEQUENCE', 'DROP SEQUENCE') THEN
      RAISE EXCEPTION '% may not run %', current_user, command.command_tag USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- Each role creates only the schemas it needs, so neither can take a name
    -- another component trusts, such as a role's name or the schemas the
    -- tile server's functions read. No schema for one of Overture's
    -- ODbL-licensed themes can sit beside data-manager's Overture places.
    IF command.object_type = 'schema' AND (
      (current_user = '${DATA_MANAGER_ROLE}' AND command.object_identity !~ data_manager_schemas)
      OR (current_user = '${API_ROLE}' AND command.object_identity !~ api_schemas))
    THEN
      RAISE EXCEPTION '% may not create or rename a schema to %', current_user, command.object_identity
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- An extension's role creates only the schemas its tag names. A tag
    -- whose schema list cannot be read admits none.
    extension_tag := pg_catalog.shobj_description(
      (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user), 'pg_authid');
    IF command.object_type = 'schema' AND extension_tag LIKE 'openmapx:extension=%' AND NOT coalesce(
      command.object_identity = ANY (string_to_array(substring(extension_tag from 'schemas=([a-z0-9_,]*)\$'), ',')),
      false)
    THEN
      RAISE EXCEPTION '% may not create or rename a schema to %', current_user, command.object_identity
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END LOOP;
END;
\$\$;
-- The event triggers run as the role issuing the command, which therefore
-- reaches these read-only catalog checks and nothing else in the schema.
GRANT USAGE ON SCHEMA openmapx_guard TO PUBLIC;
REVOKE ALL ON FUNCTION openmapx_guard.refuse_code() FROM PUBLIC;
REVOKE ALL ON FUNCTION openmapx_guard.check_ddl() FROM PUBLIC;
DROP EVENT TRIGGER IF EXISTS openmapx_guard_refuse_code;
CREATE EVENT TRIGGER openmapx_guard_refuse_code ON ddl_command_start EXECUTE FUNCTION openmapx_guard.refuse_code();
DROP EVENT TRIGGER IF EXISTS openmapx_guard_check_ddl;
CREATE EVENT TRIGGER openmapx_guard_check_ddl ON ddl_command_end WHEN TAG IN ('CREATE SCHEMA', 'ALTER SCHEMA') EXECUTE FUNCTION openmapx_guard.check_ddl();
SQL
echo "[openmapx-postgis] database roles ${API_ROLE} and ${DATA_MANAGER_ROLE} ready"

# The tile server's login, and the role its functions run as. Martin may only
# call the functions in the `tiles` schema, so its role reads no table. Each
# function runs as `openmapx_tiles_owner`, which cannot log in, is no
# superuser and only reads, so the code a tile reaches, a provider's among
# it, never runs with more rights than that.
#
# The traffic-flow function names no provider. A flow tile provider is any
# function `<schema>.segment_flow(integer, integer, integer, json) RETURNS
# bytea`, a plain function, on which the owner role holds an explicit EXECUTE
# grant and in whose schema it holds USAGE, outside the schemas `tiles` and
# `public` and owned by neither a superuser nor a role of OpenMapX's own: the
# API owns `public` and can grant what it creates there to anyone, and its
# code must never run as the tile owner. With several
# providers the alphabetically first schema answers; with none the tile fails
# with undefined_function. A provider reads its own tables through its own
# helper functions and may call PostGIS unqualified, hence `extensions` on the
# search path. Martin itself asks for the PostGIS version unqualified when it
# connects, so its login searches `extensions` too; neither searches public.
# PostGIS grants the owner role nothing in a provider's schema: the provider
# grants it exactly the tables and functions its tile reads, so tiles render
# as soon as the provider has done so, with no restart, and the rest of its
# data stays unreadable. A restore keeps the grants.
# Without MARTIN_DB_PASSWORD the tile server cannot log in.
if [ -n "${MARTIN_DB_PASSWORD:-}" ]; then
  ESCAPED_TILES_PASSWORD=${MARTIN_DB_PASSWORD//\'/\'\'}
  TILES_LOGIN="LOGIN PASSWORD '${ESCAPED_TILES_PASSWORD}'"
else
  TILES_LOGIN="NOLOGIN PASSWORD NULL"
fi
run_sql "${POSTGRES_DB:-$PG_USER}" <<SQL
SELECT 'CREATE ROLE ${TILES_ROLE}' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${TILES_ROLE}')
\gexec
SELECT 'CREATE ROLE ${TILES_OWNER}' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${TILES_OWNER}')
\gexec
ALTER ROLE ${TILES_ROLE} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT ${TILES_LOGIN};
ALTER ROLE ${TILES_OWNER} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT NOLOGIN PASSWORD NULL;
ALTER ROLE ${TILES_ROLE} RESET ALL;
ALTER ROLE ${TILES_OWNER} RESET ALL;
SELECT format('ALTER ROLE %I IN DATABASE %I RESET ALL', r, current_database())
  FROM unnest(ARRAY['${TILES_ROLE}', '${TILES_OWNER}']) r
\gexec
ALTER ROLE ${TILES_ROLE} SET search_path = extensions;
CREATE SCHEMA IF NOT EXISTS tiles;
ALTER SCHEMA tiles OWNER TO CURRENT_USER;
REVOKE ALL ON SCHEMA tiles FROM PUBLIC;
GRANT USAGE ON SCHEMA tiles TO ${TILES_ROLE}, ${TILES_OWNER};
CREATE OR REPLACE FUNCTION tiles.segment_flow(z integer, x integer, y integer, query_params json)
  RETURNS bytea
  LANGUAGE plpgsql STABLE STRICT SECURITY DEFINER
  SET search_path = pg_catalog, extensions, pg_temp
AS \$\$
DECLARE
  provider regprocedure;
  tile bytea;
BEGIN
  SELECT p.oid::regprocedure INTO provider
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_roles r ON r.oid = p.proowner
   WHERE p.proname = 'segment_flow'
     AND p.prokind = 'f'
     AND NOT p.proretset
     AND n.nspname NOT IN ('tiles', 'public')
     AND has_schema_privilege(n.oid, 'USAGE')
     AND NOT r.rolsuper
     AND NOT starts_with(r.rolname, 'openmapx_')
     AND p.prorettype = 'bytea'::regtype
     AND pg_catalog.oidvectortypes(p.proargtypes) = 'integer, integer, integer, json'
     AND EXISTS (
       SELECT FROM aclexplode(p.proacl) acl
        WHERE acl.grantee = (SELECT oid FROM pg_roles WHERE rolname = current_user)
          AND acl.privilege_type = 'EXECUTE')
   ORDER BY n.nspname
   LIMIT 1;
  IF provider IS NULL THEN
    RAISE EXCEPTION 'no flow tile provider is installed' USING ERRCODE = 'undefined_function';
  END IF;
  EXECUTE format('SELECT %s(\$1, \$2, \$3, \$4)', provider::regproc) INTO tile USING z, x, y, query_params;
  RETURN tile;
END;
\$\$;
ALTER FUNCTION tiles.segment_flow(integer, integer, integer, json) OWNER TO ${TILES_OWNER};
REVOKE ALL ON FUNCTION tiles.segment_flow(integer, integer, integer, json) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tiles.segment_flow(integer, integer, integer, json) TO ${TILES_ROLE};
SQL
echo "[openmapx-postgis] tile server role ${TILES_ROLE} ready"

# Mark the sync as done. Healthcheck only returns success after this exists,
# so dependents waiting on `condition: service_healthy` start with a known-
# good password baseline.
run_initialization_command touch "$SYNC_SENTINEL"

# Hand control back to postgres in the foreground; container exit code
# matches postgres'.
finish_shutdown
