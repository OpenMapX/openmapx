#!/bin/sh
# Starts Valkey with a data limit below the container's memory limit.
#
# Without one, Valkey grows until the kernel kills it. That loses everything
# since the last snapshot, and loading the snapshot can end the same way.
#
# Each service passes its own policy. Cache entries can be evicted, while
# coordination writes must fail at capacity so active limits stay in force.
set -eu

stock=${OPENMAPX_VALKEY_STOCK_ENTRYPOINT:-docker-entrypoint.sh}
cgroup=${OPENMAPX_CGROUP_DIRECTORY:-/sys/fs/cgroup}

limit=
# The first file is cgroup v2, the second cgroup v1.
for file in "$cgroup/memory.max" "$cgroup/memory/memory.limit_in_bytes"; do
  [ -r "$file" ] || continue
  limit=$(cat "$file")
  break
done

case $limit in
  # No limit, or none that this container can see.
  "" | *[!0-9]*) exec "$stock" "$@" ;;
esac

# The remaining quarter covers fragmentation, client buffers and the pages that
# change while a snapshot is written.
exec "$stock" "$@" --maxmemory "$((limit / 4 * 3))"
