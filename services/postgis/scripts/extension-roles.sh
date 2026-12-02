#!/usr/bin/env bash
# The database roles of extension services. This script is the only place
# their SQL lives; the operations agent and the host CLI run it inside the
# PostGIS container:
#
#   openmapx-extension-roles provision <role> <extensionId> <schemasCsv|-> <searchPathCsv>
#       stdin: the password, one line
#       stdout line 1: created | updated | foreign | invalid
#   openmapx-extension-roles remove <role> <extensionId>
#       stdout line 1: removed | absent | foreign | invalid
#       after "removed", one dropped schema name per line
#   openmapx-extension-roles inspect <role>
#       stdout line 1: absent | untagged | tagged | invalid
#       after "tagged", line 2 is the tag
#
# The script exits 0 whenever it could decide, so a failure means only that it
# could not run (no database, a broken connection). A role belongs to an
# extension through its comment, `openmapx:extension=<id>;schemas=<csv>`: only
# a role with CREATEROLE can change it, every role can read it, and the guard
# in the entrypoint uses it to limit the schemas the role may create.
#
# Every argument is checked here again, because the host CLI can call this
# script directly. Names reach SQL only as psql variables, quoted by psql or
# by format(); the SQL below is in quoted heredocs, which the shell does not
# expand. The password arrives on stdin, never as an argument, and is the one
# value written into the text psql reads, after it matched its pattern.
set -euo pipefail
export LC_ALL=C

# Copies of DATABASE_ROLE_NAME_PATTERN, DATABASE_SCHEMA_NAME_PATTERN and
# COMPONENT_ID_PATTERN in packages/extension-contracts; a test compares them.
readonly ROLE_PATTERN='^[a-z][a-z0-9_]{2,62}$'
readonly SCHEMA_PATTERN='^[a-z][a-z0-9_]{0,62}$'
readonly SCHEMA_LIST_PATTERN='^[a-z][a-z0-9_]{0,62}(,[a-z][a-z0-9_]{0,62})*$'
readonly EXTENSION_ID_PATTERN='^[a-z0-9]+(-[a-z0-9]+)*$'
readonly EXTENSION_ID_MAX_LENGTH=48
readonly PASSWORD_PATTERN='^[a-f0-9]{64}$'

answer() {
  printf '%s\n' "$1"
  exit 0
}

# What isReservedDatabaseName refuses: names of PostgreSQL and of OpenMapX.
is_reserved() {
  case "$1" in
    public | tiles | data_manager | drizzle | extensions | information_schema | postgres) return 0 ;;
    pg_* | ext_* | openmapx_*) return 0 ;;
  esac
  [[ $1 =~ ^(osm_search|notable_places|overture_places|ambient_places|overture_embeddings)(__staging|__previous)?$ ]]
}

valid_role() {
  [[ $1 =~ $ROLE_PATTERN ]] && ! is_reserved "$1"
}

valid_extension_id() {
  [[ ${#1} -le $EXTENSION_ID_MAX_LENGTH && $1 =~ $EXTENSION_ID_PATTERN ]]
}

# A comma-separated list of schema names. The whole list is matched first, so
# no separator other than a comma (a newline above all) can hide an entry.
valid_schema_list() {
  local list="$1" check_reserved="$2" name
  local -a names
  [[ $list =~ $SCHEMA_LIST_PATTERN ]] || return 1
  IFS=, read -r -a names <<<"$list"
  for name in "${names[@]}"; do
    [[ $name =~ $SCHEMA_PATTERN ]] || return 1
    if [ "$check_reserved" = yes ] && is_reserved "$name"; then return 1; fi
  done
}

# psql as the superuser over the local socket, exactly like the entrypoint.
# `log_statement=none` keeps the password off the server log, and the search
# path holds only the catalogs, so no object another role created can stand
# in for a function this SQL calls. psql's own messages could quote a
# statement that carries the password, so they are discarded; the exit status
# says whether the script ran.
run_psql() {
  local user="${POSTGRES_USER:-postgres}"
  PGOPTIONS="-c log_statement=none -c log_min_error_statement=panic -c search_path=pg_catalog,pg_temp" \
    psql -U "$user" -d "${POSTGRES_DB:-$user}" -h /var/run/postgresql \
    -v ON_ERROR_STOP=1 --no-psqlrc -q --single-transaction --tuples-only --no-align \
    "$@" -f - 2>/dev/null
}

provision() {
  [ "$#" -eq 4 ] || answer invalid
  local role="$1" extension="$2" schemas="$3" search_path="$4" password=""
  valid_role "$role" || answer invalid
  valid_extension_id "$extension" || answer invalid
  if [ "$schemas" = "-" ]; then
    schemas=""
  else
    valid_schema_list "$schemas" yes || answer invalid
  fi
  valid_schema_list "$search_path" no || answer invalid
  IFS= read -r password || true
  [[ $password =~ $PASSWORD_PATTERN ]] || answer invalid

  {
    printf '\\set ext_password %s\n' "$password"
    cat <<'SQL'
SELECT CASE
    WHEN r.oid IS NULL THEN 'created'
    WHEN starts_with(coalesce(pg_catalog.shobj_description(r.oid, 'pg_authid'), ''),
      'openmapx:extension=' || :'ext_id' || ';') THEN 'updated'
    ELSE 'foreign'
  END AS ext_verdict
  FROM (VALUES (1)) AS one LEFT JOIN pg_catalog.pg_roles r ON r.rolname = :'ext_role'
\gset
\echo :ext_verdict
SELECT :'ext_verdict' <> 'foreign' AS ext_proceed
\gset
\if :ext_proceed
SELECT format('CREATE ROLE %I', :'ext_role')
  WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = :'ext_role')
\gexec
SELECT format('ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
    :'ext_role', :'ext_password')
\gexec
SELECT format('ALTER ROLE %I RESET ALL', :'ext_role')
\gexec
SELECT format('ALTER ROLE %I SET search_path = %s', :'ext_role',
    string_agg(format('%I', name), ', ' ORDER BY position))
  FROM unnest(string_to_array(:'ext_search_path', ',')) WITH ORDINALITY AS entry(name, position)
\gexec
SELECT format(CASE WHEN :'ext_schemas' = '' THEN 'REVOKE CREATE ON DATABASE %I FROM %I'
    ELSE 'GRANT CREATE ON DATABASE %I TO %I' END, current_database(), :'ext_role')
\gexec
SELECT format('COMMENT ON ROLE %I IS %L', :'ext_role',
    'openmapx:extension=' || :'ext_id' || ';schemas=' || :'ext_schemas')
\gexec
\endif
SQL
  } | run_psql -v ext_role="$role" -v ext_id="$extension" -v ext_schemas="$schemas" \
    -v ext_search_path="$search_path"
}

remove() {
  [ "$#" -eq 2 ] || answer invalid
  local role="$1" extension="$2"
  valid_role "$role" || answer invalid
  valid_extension_id "$extension" || answer invalid

  # Only the schemas the tag names and the role owns are dropped by name, so a
  # schema of another role is never dropped with CASCADE. DROP OWNED then
  # removes everything else the role owns in this database, and its grants.
  run_psql -v ext_role="$role" -v ext_id="$extension" <<'SQL'
SELECT CASE
    WHEN r.oid IS NULL THEN 'absent'
    WHEN starts_with(coalesce(pg_catalog.shobj_description(r.oid, 'pg_authid'), ''),
      'openmapx:extension=' || :'ext_id' || ';') THEN 'removed'
    ELSE 'foreign'
  END AS ext_verdict
  FROM (VALUES (1)) AS one LEFT JOIN pg_catalog.pg_roles r ON r.rolname = :'ext_role'
\gset
\echo :ext_verdict
SELECT :'ext_verdict' = 'removed' AS ext_proceed
\gset
\if :ext_proceed
SELECT format('ALTER ROLE %I NOLOGIN', :'ext_role')
\gexec
SELECT count(pg_catalog.pg_terminate_backend(pid)) AS ext_terminated
  FROM pg_catalog.pg_stat_activity WHERE usename = :'ext_role'
\gset
CREATE TEMPORARY TABLE ext_dropped_schemas ON COMMIT DROP AS
  SELECT n.nspname::text AS name
  FROM pg_catalog.pg_namespace n
  JOIN pg_catalog.pg_roles r ON r.oid = n.nspowner AND r.rolname = :'ext_role'
  WHERE n.nspname = ANY (string_to_array(substring(
    pg_catalog.shobj_description(r.oid, 'pg_authid') from 'schemas=([a-z0-9_,]*)$'), ','));
SELECT name FROM ext_dropped_schemas ORDER BY name;
SELECT format('DROP SCHEMA IF EXISTS %I CASCADE', name) FROM ext_dropped_schemas ORDER BY name
\gexec
SELECT format('DROP OWNED BY %I', :'ext_role')
\gexec
SELECT format('DROP ROLE %I', :'ext_role')
\gexec
\endif
SQL
}

inspect() {
  [ "$#" -eq 1 ] || answer invalid
  local role="$1"
  valid_role "$role" || answer invalid

  run_psql -v ext_role="$role" <<'SQL'
SELECT CASE
    WHEN r.oid IS NULL THEN 'absent'
    WHEN starts_with(coalesce(pg_catalog.shobj_description(r.oid, 'pg_authid'), ''),
      'openmapx:extension=') THEN 'tagged'
    ELSE 'untagged'
  END AS ext_verdict
  FROM (VALUES (1)) AS one LEFT JOIN pg_catalog.pg_roles r ON r.rolname = :'ext_role'
\gset
\echo :ext_verdict
SELECT :'ext_verdict' = 'tagged' AS ext_tagged
\gset
\if :ext_tagged
SELECT pg_catalog.shobj_description(r.oid, 'pg_authid')
  FROM pg_catalog.pg_roles r WHERE r.rolname = :'ext_role';
\endif
SQL
}

[ "$#" -ge 1 ] || answer invalid
verb="$1"
shift
case "$verb" in
  provision) provision "$@" ;;
  remove) remove "$@" ;;
  inspect) inspect "$@" ;;
  *) answer invalid ;;
esac
