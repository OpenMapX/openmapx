---
impacts: [migration, security, operator-action]
---

## What changes

The managed services move to releases that fix published vulnerabilities: PostgreSQL 19.0 (18.7 for the managed Dawarich database), Valkey 9.2.2, Elasticsearch 8.19.26, Traefik 3.8.2 and nginx 1.31.11. The application images move from Node.js 24 to 26.15.1, and the web app to Next.js 16.5.2. PostGIS moves from 3.6 to 3.7. OpenMapX updates the extension in its database when PostgreSQL starts.

Valkey and Elasticsearch store data in a form the previous versions cannot read.

Outgoing mail with a malformed sender or recipient address is now refused before it reaches the mail server.

## Who is affected

All installations. Returning to an earlier release affects Valkey, and Elasticsearch where Pelias is used.

## Required action

Apply the update. Apart from the [platform database](./postgresql-19.md), no data needs to be converted by hand.

If you return to the previous release and Valkey does not start, stop `redis` and delete its `openmapx-redisdata` volume. It holds only cache and rate limits. If Elasticsearch does not start, rebuild the Pelias index. Check that `EMAIL_FROM_ADDRESS` is a valid address if mail stops being sent.
