---
title: Install OpenMapX
description: Start the default Docker services on Linux, open the map and set up your first administrator.
---

# Install OpenMapX

Start a map on one Linux server without a source checkout. You can pan and zoom before configuring search or routing. The default map can request tiles from OpenFreeMap. [Choose a tile source](../guides/map-tiles.md) first if requests must stay on your network.

**Anyone who can reach the site can use the map without signing in.** For a private instance, restrict access at the network or proxy before starting services.

- Use a [64-bit Linux x86 server](./requirements.md) with Docker Engine, `docker compose`, curl, OpenSSL and a non-root account with sudo and access to `/var/run/docker.sock`.
- Point a hostname at the server. Publish an IPv6 address only if it works end to end.
- For public access, open ports 80 and 443 for Traefik. If those ports are in use or the certificate authority cannot reach port 80, [use an existing proxy](./managing-services.md#behind-an-existing-reverse-proxy) with a certificate your clients trust.

## 1. Install the launcher

The `openmapx` launcher runs the command-line tools from an OpenMapX image. It gives that container access to the Docker socket, your instance directory and your working directory. Use a trusted image and work from a private directory.

**For evaluation**, the `main` channel provides development builds. Use a fresh host without production data. Run these commands as the deployment account. Stop if any command fails.

```bash
mkdir -m 700 "$HOME/openmapx"
cd "$HOME/openmapx"
tag=ghcr.io/openmapx/ops-agent:main
docker pull "$tag"
image=$(docker image inspect --format '{{index .RepoDigests 0}}' "$tag")
docker run --rm --entrypoint /sbin/tini "$image" -- \
  node /app/apps/ops-agent/dist/cli.mjs \
  launcher print --image "$image" > openmapx.new &&
  grep -Fx "BOOTSTRAP_IMAGE='$image'" openmapx.new &&
  sudo install -m 0755 openmapx.new /usr/local/bin/openmapx
```

The printed image should start with `ghcr.io/openmapx/ops-agent@sha256:`. The digest selects the image you just pulled. Check the registry and your access to it if pulling fails.

<details>
<summary>Install a named release instead, when one is available</summary>

Check [GitHub Releases](https://github.com/OpenMapX/openmapx/releases) for a published product version that supports your platform and a clean install. Create the private directory above, then download `openmapx` and `SHA256SUMS` from that same release into it.

```bash
sha256sum --check --ignore-missing SHA256SUMS
```

Only after you see `openmapx: OK`, run `sudo install -m 0755 openmapx /usr/local/bin/openmapx`. In step 2 set `OPENMAPX_RELEASE` to the exact version including its leading `v`. The default channel, `stable`, fails if no stable release exists. The `preview` channel also requires a published prerelease.

</details>

## 2. Configure the instance

Run the remaining commands in the instance directory as its owner.

```bash
openmapx init .
openssl rand -hex 32
openssl rand -hex 32
```

Edit `infra/docker/.env`. Replace or uncomment each setting, adding missing lines. Use the first random value for `POSTGRES_PASSWORD` and the second for `BETTER_AUTH_SECRET`. Keep them private.

```dotenv
OPENMAPX_RELEASE=main
DOMAIN=maps.example.org
ACME_EMAIL=admin@example.org
TRANSITOUS_COUNTRIES=de
TRANSITOUS_SYNC_CRON=disabled
```

Replace the hostname, certificate contact and country. The regional transit policy needs a country or feed selection even without a local transit engine. Disabling scheduled preparation keeps that work off this server until you [configure transit](../guides/transit-engines.md).

By default, Data Manager also downloads [notable places](./configuration.md#notable-places-for-search) from Wikidata through QLever on first startup and refreshes the index monthly. To skip both requests, add `NOTABLE_PLACES_REFRESH_CRON=off` before the first start.

`init` sets the host path, owner and Docker group. If it refuses the directory, check [ownership and permissions](./requirements.md#host-access). Keep the generated `.env` and `secrets/` files together with your protected [recovery material](../administration/backup-and-restore.md).

## 3. Start the map

```bash
openmapx services selected
openmapx compose release
openmapx compose release --status
```

Keep the default services. The effective list includes the API, web app, PostgreSQL, Valkey (`redis`), Traefik, `well-known`, Data Manager, the operations agent and the private Transitous runner.

`compose release` pins the application images and generates the configuration. If the launcher and selected release differ, run the exact `openmapx --release sha256:… compose release` command it prints. Check that `--status` lists the selected images before proceeding. Use [Updates](./upgrading.md) for subsequent upgrades.

Start the database and API before checking Data Manager. Dependencies start automatically. Omit `traefik` if you excluded it for an external proxy.

```bash
openmapx services start postgis redis traefik api data-manager
openmapx services status
curl -fsS http://127.0.0.1:4000/status
```

Data Manager waits up to five minutes for the API to migrate the database. Repeat the status request until it returns `"ok": true` and `"dataDir": "/data"`. If it keeps failing, check `openmapx services logs api --tail 100` and `openmapx services logs data-manager --tail 100` for missing secrets or transit settings. See [First installation failed](../overview/troubleshooting.md#first-installation-failed) before retrying.

```bash
openmapx compose up
openmapx services status
```

Open `https://maps.example.org` with your hostname. Check the certificate and zoom in until streets appear. For a private installation, try the address and `/api/status` from outside the allowed network too. Both should be inaccessible to an unauthorized visitor. If HTTPS fails, check DNS, incoming port 80 for certificate validation and `openmapx services logs traefik --tail 100`. If the page opens without streets, check [map tiles](../guides/map-tiles.md).

## 4. Set up your administrator

Choose **Sign in → Create account** in the web app. Enter your name, email and a password. Review the Terms of Use and Privacy Policy and select the checkbox if you agree. When prompted to check your email, follow the verification link if mail is configured.

Run `openmapx users list` on the host and find your exact saved email. Use it in place of `you@example.org` below. If mail is unavailable, verify only the new account you just created.

```bash
openmapx users verify you@example.org
```

Sign in to confirm you control the account. Then grant it administrator access.

```bash
openmapx users promote you@example.org
```

Sign out, sign back in and open `/admin`. Set up delivery under **Settings → Email**, save and send a test. Review [administrator access and two-factor authentication](../administration/users-and-access.md) before inviting users.

## 5. Try a search

**With a MapTiler key**, open **Admin → Integrations → MapTiler Geocoding** (`geocoding-maptiler`) and save the key under **Credentials**. MapTiler is the default when neither Tachyon nor Photon runs locally. A key saved under **Settings → Map** only configures the map. Review the [provider requirements](../guides/integration-directory.mdx#geocoding-maptiler) before sending searches.

**Without a key**, [set up local Tachyon](../guides/geocoders.md#tachyon) for worldwide search or choose [Photon](../guides/geocoders.md#photon). Apply the local selection to the API. **Geocoding → Configuration → Provider order** defaults to Photon Geocoding alone with either local service. A saved order takes precedence. Selecting Photon without a local service or configured endpoint can send searches to Komoot's public demo.

Search for a known street in your region. Check the credits under the suggestions, select a result and check its position. If nothing appears, check the provider's **Health** tab and [provider order](../guides/geocoders.md#pointing-the-app-at-your-geocoder).

## 6. Get directions

**For a quick test without a key**, right-click a road on the map and choose **From here**. Right-click a point on a connected road, choose **To here** and select driving. With the default settings, OpenMapX sends the waypoints to the [public OSRM demo](../guides/routing-engines.md#engine-request-budgets). OpenMapX uses it for driving only and limits it to 60 requests per minute. Allow at least a second between requests. The demo is for occasional, non-commercial use.

**For regular use**, [set up local Valhalla](../guides/routing-engines.md#valhalla) with a regional extract covering the journey. Wait for the graph build to finish and [verify the engine](../guides/routing-engines.md#verifying-the-engine). Try the same trip and check that the map shows a route and travel time. Disable OSRM if you do not want the public demo to receive trips outside the region or during an outage.

Before relying on the instance, [make and verify a backup](../administration/backup-and-restore.md). Set up the host timers for [daily backups](../administration/backup-and-restore.md#set-up-the-host-timer) and for [restarting unhealthy services](../administration/monitoring.md#set-up-the-watchdog-timer).
