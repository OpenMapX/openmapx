---
title: Install OpenMapX
description: Start the default Docker services on Linux, open the map and set up your first administrator.
---

# Install OpenMapX

Start a map on one Linux server without a source checkout. You can pan and zoom before configuring search or routing. This example chooses OpenFreeMap for tiles and fonts. Visitors disclose their IP address and viewed area to OpenFreeMap. [Choose a tile source](../guides/map-tiles.md) first if requests must stay on your network.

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
tag=ghcr.io/openmapx/cli:main
docker pull "$tag"
image=$(docker image inspect --format '{{index .RepoDigests 0}}' "$tag")
docker run --rm --entrypoint /sbin/tini "$image" -- \
  node /app/packages/cli/dist/cli.mjs \
  launcher print --image "$image" > openmapx.new &&
  grep -Fx "BOOTSTRAP_IMAGE='$image'" openmapx.new &&
  sudo install -m 0755 openmapx.new /usr/local/bin/openmapx
```

The printed image should start with `ghcr.io/openmapx/cli@sha256:`. The digest selects the image you just pulled. Check the registry and your access to it if pulling fails.

<details>
<summary>Install a named release instead, when one is available</summary>

Check [GitHub Releases](https://github.com/OpenMapX/openmapx/releases) for a published product version that supports your platform and a clean install. Create the private directory above, then download `openmapx` and `SHA256SUMS` from that same release into it.

```bash
sha256sum --check --ignore-missing SHA256SUMS
```

`2027.1.0-beta.1` is the first beta of the year’s first feature release, and `2027.2.0` is the second feature release of 2027 in any month. Check the release notes for required actions.

Only after you see `openmapx: OK`, run `sudo install -m 0755 openmapx /usr/local/bin/openmapx`. In step 2 set `OPENMAPX_RELEASE` to the exact version including its leading `v` (for example, `OPENMAPX_RELEASE=v2027.1.0-beta.1`). The default channel, `stable`, fails if no stable release exists. The `preview` channel also requires a published prerelease.

</details>

## 2. Configure the instance

Run the remaining commands in the instance directory as its owner. To keep third-party queries off, replace `--map openfreemap` with `--map local` and prepare local tiles before testing the map. Omit the option to choose later in Admin. Values written to the environment take precedence over Admin settings.

```bash
openmapx init . --map openfreemap
openssl rand -hex 32
openssl rand -hex 32
```

To plan providers at the same time, append `--search nl --routing local` to the init command. Replace `nl` with your country code. The CLI reads the Tachyon catalogue from GitHub Container Registry, estimates space for your country and worldwide towns, checks the initial disk budget and prints the host steps. This leaves the regional import permissions unchanged. Verify the allowed regions and countries before importing any regional data. Choose `hosted` for either option to see the account steps for overpass.ch. Omitting a choice defers it. Run the printed commands separately after setup. No plan downloads indexes, starts a service or activates a paid account.

Edit `infra/docker/.env`. Replace or uncomment each setting, adding missing lines. Use the first random value for `POSTGRES_PASSWORD` and the second for `BETTER_AUTH_SECRET`. Keep them private.

```dotenv
OPENMAPX_RELEASE=main
DOMAIN=maps.example.org
ACME_EMAIL=admin@example.org
```

Replace the hostname and certificate contact with your own.

By default, Data Manager downloads notable places from Wikidata through QLever on first startup and refreshes the index monthly. To skip these requests, [turn off the refresh](./configuration.md#notable-places-for-search) before the first start.

`init` sets the host path and owner. If it refuses the directory, check [ownership and permissions](./requirements.md#host-access). Keep the generated `.env` and `secrets/` files together with your protected [recovery material](../administration/backup-and-restore.md).

## 3. Start the map

```bash
openmapx services selected
openmapx compose release
openmapx compose release --status
```

Keep the default services. The effective list includes the API, web app, PostgreSQL, Valkey (`redis`), Traefik, `well-known` and Data Manager. You can [configure transit](../guides/transit-engines.md) later.

`compose release` pins the application images and generates the configuration. If the launcher and selected release differ, run the exact `openmapx --release sha256:… compose release` command it prints. Check that `--status` lists the selected images before proceeding. Use [Updates](./upgrading.md) for subsequent upgrades.

Start the database and API before checking Data Manager. Dependencies start automatically. Omit `traefik` if you excluded it for an external proxy.

```bash
openmapx services start postgis redis traefik api data-manager
openmapx services status
curl -fsS http://127.0.0.1:4000/status
```

Data Manager waits up to five minutes for the API to migrate the database. Repeat the status request until it returns `"ok": true` and `"dataDir": "/data"`. If it keeps failing, check `openmapx services logs api --tail 100` and `openmapx services logs data-manager --tail 100` for missing secrets or database errors. See [First installation failed](../overview/troubleshooting.md#first-installation-failed) before retrying.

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

For local address search choose a country and [prepare Tachyon](../guides/geocoders.md#prepare-a-country-index). For Germany, preview the transfer with `openmapx data tachyon download de world --dry-run`. Replace `de` with your country code. The optional `world` index adds towns and landmarks, without worldwide address coverage. Remove `--dry-run` to download. Follow the service activation steps and verify the loaded indexes.

For hosted search [configure an approved geocoder](../guides/geocoders.md) and check **Geocoding → Configuration → Provider order**. A saved key alone does not select a provider. You can leave search and routing unconfigured until you choose a service.

Search for a known street in your region. Check the credits under the suggestions, select a result and check its position. If nothing appears, check the provider's **Health** tab and [provider order](../guides/geocoders.md#pointing-the-app-at-your-geocoder).

## 6. Get directions

**For a quick test without a key**, right-click a road on the map and choose **From here**. Right-click a point on a connected road, choose **To here** and select driving. With the default settings, OpenMapX sends the waypoints to the [public OSRM demo](../guides/routing-engines.md#engine-request-budgets). OpenMapX uses it for driving only and limits it to 60 requests per minute. Allow at least a second between requests. The demo is for occasional, non-commercial use.

**For regular use**, [set up local Valhalla](../guides/routing-engines.md#valhalla) with a regional extract covering the journey. Wait for the graph build to finish and [verify the engine](../guides/routing-engines.md#verifying-the-engine). Try the same trip and check that the map shows a route and travel time. Disable OSRM if you do not want the public demo to receive trips outside the region or during an outage.

Before relying on the instance, [make and verify a backup](../administration/backup-and-restore.md). Set up the host timers for [daily backups](../administration/backup-and-restore.md#set-up-the-host-timer) and for [restarting unhealthy services](../administration/monitoring.md#set-up-the-watchdog-timer).
