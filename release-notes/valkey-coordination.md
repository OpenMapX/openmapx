---
impacts: [operator-action]
---

## What changes

A second Valkey service protects provider quotas, cooldowns and leases from cache eviction. The two containers keep the same total default memory limit.

## Who is affected

Operators running a development stack or supplying their own Valkey configuration.

## Required action

Start both `redis` and `redis-control` before the API. The managed stack supplies both URLs. For a manually configured API, point `REDIS_CONTROL_URL` at a separate Valkey instance with `noeviction` and the same password file. A different logical database on the cache server shares its eviction policy. Rotate credentials on both services together.

Existing counters and cooldowns are not transferred. Allow active provider quota windows to expire before resuming traffic on a previously used stack.
