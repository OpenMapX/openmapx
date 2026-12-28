#!/bin/sh

set -eu

load_secret() {
  name=$1
  case "$name" in
    DATABASE_PASSWORD | SECRET_KEY_BASE | OIDC_CLIENT_SECRET) ;;
    *)
      printf 'Refusing undeclared Dawarich secret name: %s\n' "$name" >&2
      exit 1
      ;;
  esac

  secret_file="/run/secrets/$name"
  if [ ! -r "$secret_file" ]; then
    printf 'Required Dawarich secret file is missing or unreadable: %s\n' "$name" >&2
    exit 1
  fi

  value=$(command cat "$secret_file")
  if [ -z "$value" ]; then
    printf 'Required Dawarich secret file is empty: %s\n' "$name" >&2
    exit 1
  fi

  export "$name=$value"
  unset value secret_file
}

load_secret DATABASE_PASSWORD
load_secret SECRET_KEY_BASE
load_secret OIDC_CLIENT_SECRET

# Keep the installed extensions on the database image's default versions.
# Dawarich can still start if an update fails.
update_postgis_extensions() {
  until pg_isready -q -h "$DATABASE_HOST" -p "$DATABASE_PORT"; do
    printf 'Waiting for the Dawarich database\n' >&2
    sleep 2
  done

  PGPASSWORD=$DATABASE_PASSWORD psql -X -q -v ON_ERROR_STOP=1 \
    -h "$DATABASE_HOST" -p "$DATABASE_PORT" -U "$DATABASE_USERNAME" -d "$DATABASE_NAME" <<'SQL'
SET client_min_messages = warning;
SELECT format('ALTER EXTENSION %I UPDATE', e.extname)
  FROM pg_extension e
  JOIN pg_available_extensions a ON a.name = e.extname
 WHERE e.extname IN ('postgis', 'postgis_topology') AND e.extversion <> a.default_version
\gexec
SQL
}

if ! update_postgis_extensions; then
  printf 'Could not update the PostGIS extensions of the Dawarich database. Its backups may not be restorable.\n' >&2
fi

exec /usr/local/bin/web-entrypoint.sh "$@"
