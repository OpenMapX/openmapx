#!/usr/bin/env bash
# The database roles of extension services. This script is the only place
# their SQL lives; the operations agent runs it inside the PostGIS container:
#
#   openmapx-extension-roles provision <role> <extensionId> <schemasCsv|-> <searchPathCsv>
#       stdin: the password's SCRAM-SHA-256 verifier, one line
#       stdout line 1: created | updated | foreign | invalid
#   openmapx-extension-roles remove <role> <extensionId>
#       stdout line 1: removed | absent | foreign | invalid | busy | elsewhere
#       after "removed", one dropped schema name per line; "busy" means
#       another session held a lock on the role's objects for the whole wait,
#       and nothing was changed; "elsewhere" means the role still owns or
#       holds something in another database (a database a restore kept, say),
#       which no command run in this database can drop, and nothing was changed
#   openmapx-extension-roles inspect-removal <role> <extensionId>
#       stdout: inventory digest | absent | foreign | invalid | busy | elsewhere
#   openmapx-extension-roles remove-recorded <role> <extensionId> <digest|absent>
#       as remove, refusing a changed role or set of schemas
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
# expand. The password never reaches this script: the caller computes the
# verifier PostgreSQL stores for it, which arrives on stdin, never as an
# argument, and is the one value written into the text psql reads, after it
# matched its pattern.
set -euo pipefail
export LC_ALL=C

# Copies of DATABASE_ROLE_NAME_PATTERN, DATABASE_SCHEMA_NAME_PATTERN and
# COMPONENT_ID_PATTERN in packages/extension-contracts; a test compares them.
readonly ROLE_PATTERN='^[a-z][a-z0-9_]{2,62}$'
readonly SCHEMA_PATTERN='^[a-z][a-z0-9_]{0,62}$'
readonly SCHEMA_LIST_PATTERN='^[a-z][a-z0-9_]{0,62}(,[a-z][a-z0-9_]{0,62})*$'
readonly EXTENSION_ID_PATTERN='^[a-z0-9]+(-[a-z0-9]+)*$'
readonly EXTENSION_ID_MAX_LENGTH=48
# SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>, base64, with the
# 16-byte salt and 32-byte keys the caller computes.
# shellcheck disable=SC2016 # the dollar signs are the verifier's own
readonly VERIFIER_PATTERN='^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$'
# One extension cannot take every connection the server allows its clients.
readonly CONNECTION_LIMIT=20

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

# The QUOTED_POSTGRESQL_KEYWORDS of the contracts, as far as the role pattern admits
# it: keywords a role name can use only quoted, and `none`, which PostgreSQL
# refuses even quoted.
is_keyword() {
  case "$1" in
    all | analyse | analyze | and | any | array | asc | asymmetric | both | \
    case | cast | check | collate | column | constraint | create | \
    current_catalog | current_date | current_role | current_time | \
    current_timestamp | current_user | default | deferrable | desc | distinct | \
    else | end | except | false | fetch | for | foreign | from | grant | group | \
    having | initially | intersect | into | lateral | leading | limit | \
    localtime | localtimestamp | not | null | offset | only | order | placing | \
    primary | references | returning | select | session_user | some | \
    symmetric | system_user | table | then | trailing | true | union | unique | \
    user | using | variadic | when | where | window | with | authorization | \
    binary | collation | concurrently | cross | current_schema | freeze | full | \
    ilike | inner | isnull | join | left | like | natural | notnull | outer | \
    overlaps | right | similar | tablesample | verbose | between | bigint | \
    bit | boolean | char | character | coalesce | dec | decimal | exists | \
    extract | float | greatest | grouping | inout | int | integer | interval | \
    json | json_array | json_arrayagg | json_exists | json_object | \
    json_objectagg | json_query | json_scalar | json_serialize | json_table | \
    json_value | least | merge_action | national | nchar | none | normalize | \
    nullif | numeric | out | overlay | position | precision | real | row | \
    setof | smallint | substring | time | timestamp | treat | trim | values | \
    varchar | xmlattributes | xmlconcat | xmlelement | xmlexists | xmlforest | \
    xmlnamespaces | xmlparse | xmlpi | xmlroot | xmlserialize | xmltable) return 0 ;;
  esac
  return 1
}

valid_role() {
  [[ $1 =~ $ROLE_PATTERN ]] && ! is_reserved "$1" && ! is_keyword "$1"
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
# The logging settings keep the statement that carries the verifier off the
# server log, whatever the instance logs, failed, sampled or slow, and out of
# pg_stat_statements where it is loaded (a placeholder setting where not).
# The search path holds only the catalogs, so no object another role created
# can stand in for a function this SQL calls. psql's own messages could quote
# such a statement, so the callers discard them; the exit status says whether
# the script ran.
#
# The caller's timeout ends only `docker exec`, not this script, so the
# transaction ends on its own first: `transaction_timeout` (the first argument)
# stays below the caller's timeout, and a lock held elsewhere fails the
# transaction after `lock_timeout` (the second) instead of queueing every retry
# behind it.
run_psql() {
  local user="${POSTGRES_USER:-postgres}" transaction_timeout="$1" lock_timeout="$2"
  shift 2
  PGOPTIONS="-c log_statement=none -c log_min_error_statement=panic -c log_min_duration_statement=-1 -c log_min_duration_sample=-1 -c log_transaction_sample_rate=0 -c pg_stat_statements.track=none -c lock_timeout=$lock_timeout -c transaction_timeout=$transaction_timeout -c search_path=pg_catalog,pg_temp" \
    psql -U "$user" -d "${POSTGRES_DB:-$user}" -h /var/run/postgresql \
    -v ON_ERROR_STOP=1 --no-psqlrc -q --single-transaction --tuples-only --no-align \
    "$@" -f -
}

provision() {
  [ "$#" -eq 4 ] || answer invalid
  local role="$1" extension="$2" schemas="$3" search_path="$4" verifier=""
  valid_role "$role" || answer invalid
  valid_extension_id "$extension" || answer invalid
  if [ "$schemas" = "-" ]; then
    schemas=""
  else
    valid_schema_list "$schemas" yes || answer invalid
  fi
  valid_schema_list "$search_path" no || answer invalid
  IFS= read -r verifier || true
  [[ $verifier =~ $VERIFIER_PATTERN ]] || answer invalid

  # Quoted, so psql reads its `:` and `$` literally; the pattern admits no quote.
  {
    printf "\\\\set ext_verifier '%s'\\n" "$verifier"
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
SELECT format('ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT %s PASSWORD %L',
    :'ext_role', :'ext_connection_limit', :'ext_verifier')
\gexec
SELECT format('ALTER ROLE %I RESET ALL', :'ext_role')
\gexec
SELECT format('ALTER ROLE %I IN DATABASE %I RESET ALL', :'ext_role', current_database())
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
  } | run_psql 20s 10s -v ext_role="$role" -v ext_id="$extension" -v ext_schemas="$schemas" \
    -v ext_search_path="$search_path" -v ext_connection_limit="$CONNECTION_LIMIT" 2>/dev/null
}

remove() {
  local expected=""
  case "$verb" in
    inspect-removal) [ "$#" -eq 2 ] || answer invalid; expected=inspect ;;
    remove-recorded) [ "$#" -eq 3 ] || answer invalid
      [[ $3 =~ ^[0-9a-f]{64}$ || $3 = absent ]] || answer invalid
      expected="$3" ;;
    *) [ "$#" -eq 2 ] || answer invalid ;;
  esac
  local role="$1" extension="$2"
  valid_role "$role" || answer invalid
  valid_extension_id "$extension" || answer invalid

  # Only the schemas the tag names and the role owns are dropped by name, so a
  # schema of another role is never dropped with CASCADE. DROP OWNED then
  # removes everything else the role owns in this database, and its grants,
  # also those on shared objects. The role can connect to no other database,
  # but a database a restore kept as `<db>__previous` still holds what it
  # owned there, and that keeps DROP ROLE from succeeding: such a role answers
  # "elsewhere" before anything is changed.
  #
  # Dropping a schema waits for every lock on its tables, and a backup's
  # pg_dump holds one for as long as it dumps, so this waits two minutes per
  # lock rather than ten seconds, and eight minutes for the whole removal,
  # below the caller's nine. A wait that still runs out, for one lock or all
  # of them, answers "busy": the transaction rolled back, and the caller tells
  # the operator to retry. Its output is held back until it committed, so a
  # rolled-back run never reports what it would have removed. Errors print
  # only their SQLSTATE. The database test shortens both waits; nothing in
  # the product sets them.
  local lock_wait="${OPENMAPX_EXTENSION_ROLE_LOCK_WAIT:-120s}"
  local deadline="${OPENMAPX_EXTENSION_ROLE_REMOVE_DEADLINE:-480s}"
  [[ $lock_wait =~ ^[1-9][0-9]{0,3}s$ ]] || answer invalid
  [[ $deadline =~ ^[1-9][0-9]{0,2}s$ ]] || answer invalid
  local output status=0 errors
  errors="$(mktemp)"
  # shellcheck disable=SC2064 # the path is fixed now, on purpose
  trap "rm -f '$errors'" EXIT
  output="$(run_psql "$deadline" "$lock_wait" -v ext_role="$role" -v ext_id="$extension" -v expected="$expected" 2>"$errors" <<'SQL'
\set VERBOSITY sqlstate
-- Pin the role, its tag and its owned schemas across a host purge retry.
WITH ownership AS (
  SELECT r.oid, pg_catalog.shobj_description(r.oid, 'pg_authid') AS tag,
    (SELECT jsonb_agg(jsonb_build_array(n.oid,n.nspname) ORDER BY n.oid)
       FROM pg_catalog.pg_namespace n WHERE n.nspowner = r.oid) AS schemas
    FROM pg_catalog.pg_roles r WHERE r.rolname = :'ext_role'
), inventory AS (
  SELECT *, encode(sha256(convert_to(jsonb_build_array(oid,tag,schemas)::text,'UTF8')),'hex') AS identity
  FROM ownership
)
SELECT CASE
    WHEN r.oid IS NULL THEN 'absent'
    WHEN NOT starts_with(coalesce(pg_catalog.shobj_description(r.oid, 'pg_authid'), ''),
      'openmapx:extension=' || :'ext_id' || ';') THEN 'foreign'
    WHEN EXISTS (
      SELECT FROM pg_catalog.pg_shdepend d
      WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass AND d.refobjid = r.oid
        AND (d.dbid NOT IN (0, (SELECT oid FROM pg_catalog.pg_database
                                WHERE datname = current_database()))
          OR (d.dbid = 0 AND d.deptype = 'o'))) THEN 'elsewhere'
    WHEN :'expected' <> '' AND EXISTS (
      SELECT FROM pg_catalog.pg_namespace n
      WHERE (n.nspowner = r.oid) <> (n.nspname = ANY(string_to_array(split_part(r.tag,';schemas=',2),',')))
    ) THEN 'foreign'
    WHEN :'expected' = 'inspect' THEN r.identity
    WHEN :'expected' <> '' AND :'expected' <> r.identity THEN 'invalid'
    ELSE 'removed'
  END AS ext_verdict
  FROM (VALUES (1)) AS one LEFT JOIN inventory r ON true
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
)" || status=$?
  if [ "$status" -eq 0 ]; then
    printf '%s\n' "$output"
    return 0
  fi
  # 55P03 is lock_not_available, what an expired lock_timeout raises; 25P04
  # is what an expired transaction_timeout ends the session with.
  if grep -qE '55P03|25P04' "$errors"; then answer busy; fi
  exit "$status"
}

# Before changing grants on a retained role, distinguish previously existing
# schemas from those a new grant lets its service create. Recheck both the
# tag and actual owner in the deletion transaction.
schema() {
  [ "$#" -eq 4 ] || answer invalid
  local operation="$1" role="$2" extension="$3" name="$4"
  valid_role "$role" || answer invalid
  valid_extension_id "$extension" || answer invalid
  [[ $name =~ $SCHEMA_PATTERN ]] || answer invalid
  if is_reserved "$name"; then answer invalid; fi
  run_psql 20s 10s -v ext_role="$role" -v ext_id="$extension" -v ext_schema="$name" -v operation="$operation" 2>/dev/null <<'SQL'
SELECT CASE
  WHEN n.oid IS NULL THEN 'absent'
  WHEN r.rolname = :'ext_role' AND starts_with(tag,'openmapx:extension=' || :'ext_id' || ';schemas=')
    AND (:'operation' = 'inspect-schema' OR :'ext_schema' = ANY(string_to_array(split_part(tag,';schemas=',2),',')))
    THEN 'owned'
  ELSE 'foreign'
  END AS verdict
FROM (VALUES (1)) one LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = :'ext_schema'
LEFT JOIN pg_catalog.pg_roles r ON r.oid = n.nspowner
CROSS JOIN LATERAL (SELECT pg_catalog.shobj_description(r.oid,'pg_authid') AS tag) t
\gset
SELECT :'verdict' = 'owned' AND :'operation' = 'remove-schema' AS dropping
\gset
\if :dropping
SELECT format('DROP SCHEMA %I CASCADE', :'ext_schema')
\gexec
\endif
\echo :verdict
SQL
}

inspect() {
  [ "$#" -eq 1 ] || answer invalid
  local role="$1"
  valid_role "$role" || answer invalid

  run_psql 20s 10s -v ext_role="$role" 2>/dev/null <<'SQL'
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
  remove | inspect-removal | remove-recorded) remove "$@" ;;
  inspect) inspect "$@" ;;
  inspect-schema | remove-schema) schema "$verb" "$@" ;;
  *) answer invalid ;;
esac
