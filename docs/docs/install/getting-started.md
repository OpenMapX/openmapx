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

Run the remaining commands in the empty instance directory as its owner. Start with a new database and storage. Keep any pre-beta installation and its backups separate. The CLI refuses to restore an earlier or unverified database baseline. For a compatible backup use [restore on a fresh host](../administration/backup-and-restore.md) instead of guided setup.

```bash
openmapx init . --guided
```

Choose the map, address search and routing separately. Press Enter to defer a choice. Review the named recipients, disk estimate and settings, then confirm. You can decline the index download and still create the instance. The CLI writes ordinary settings to `infra/docker/.env`. These take precedence over Admin settings. It starts no services.

- **Map** — Choose `openfreemap` for online vectors and fonts or `local` for **Local queries**. With Local queries, [prepare local tiles](../guides/map-tiles.md) before testing the map. This setting blocks third-party maps and queries. Host downloads and updates still need network access.
- **Search** — Enter one two-letter country code to read the Tachyon catalogue from GitHub Container Registry. GitHub receives the host IP and can see which indexes you download. Check the estimated initial space and peak workspace for updates. Approving the download installs the selected country's addresses and worldwide towns, then selects Tachyon for first startup. This choice grants no regional import permissions. For [more countries](../guides/geocoders.md#prepare-a-country-index), add named indexes after setup. A `planet` preview only estimates space. One unrecognized source stops installation of the whole batch. A download without arguments refreshes only the installed files once you have a country index.
- **Routing** — Choose `local` for Valhalla. You can authorize one regional extract, for example `europe/andorra`, as the deployment's default region. Build the graph separately in [step 6](#6-get-directions). Check `OPENMAPX_ALLOWED_REGIONS` and `OPENMAPX_ALLOWED_COUNTRIES` in the generated file before importing data. The launcher does not forward your shell environment. Selecting a region fills the region list only. Authorize countries separately before a timetable import. When running the CLI directly from source, existing lists in its environment limit your choices and persist in the generated file.
- **Famous places** — Accept to let search know landmarks, so that “Matterhorn” finds the mountain and not a street of that name nearby. After startup, Data Manager downloads about 139,000 names and positions from Wikidata through `qlever.dev` and refreshes them each month. That service sees your server's IP address and domain, but no searches. The suggested answer is yes, or no with Local queries.
- **Hosted search or routing** — Choose `hosted` for either function to select its primary provider at `api.overpass.ch`. Search sends text and location bias. Basic directions send waypoints and route options. In Admin, confirm the corresponding paid plan and save a separate server credential in **Photon Geocoding** or **Valhalla Routing**. Then open **System settings → Approved source IDs**, review each configured account and select `overpass-ch-geocoding` or `overpass-ch-routing` as appropriate. The account stays disabled until you complete this review. Keep credentials out of command arguments. With Local queries, neither hosted option is available.

For a scripted install, use flags instead of `--guided`. Preview first. The country option reads catalogue metadata even with `--dry-run`. Only `--download-tachyon` authorizes the index transfer. Famous places are included unless you add `--no-notable-places`. With `--map local` they are left out unless you add `--notable-places`. Replace the example country and routing region with your choices.

```bash
openmapx init . --map openfreemap --search ad --routing local --region europe/andorra --dry-run
openmapx init . --map openfreemap --search ad --routing local --region europe/andorra --download-tachyon
```

If a transfer fails after the instance is created, keep the generated file and continue setting up the map. For `Unrecognized Tachyon sources`, follow the [country index instructions](../guides/geocoders.md#prepare-a-country-index) to build the affected index locally. For an interrupted transfer, retry with the same country and `world` explicitly, for example `openmapx data tachyon download ad world`, then run `openmapx services enable tachyon`. If the retry says that Tachyon is busy, [check the operation that holds it](./upgrading.md#operations-whose-outcome-is-unknown). Running `openmapx data tachyon download` without codes on a new installation requests the entire catalogue.

Generate two independent random values.

```bash
openssl rand -hex 32
openssl rand -hex 32
```

Edit `infra/docker/.env`. Replace or uncomment each setting, adding missing lines. Use the first random value for `POSTGRES_PASSWORD` and the second for `BETTER_AUTH_SECRET`. Keep them private.

```dotenv
OPENMAPX_RELEASE=main
DOMAIN=maps.example.org
ACME_EMAIL=admin@example.org
```

Replace the hostname and certificate contact with your own.

A plain `openmapx init .` without provider choices leaves [famous places](./configuration.md#notable-places-for-search) out. Search then has little to tell a landmark from a namesake nearby.

`init` sets the host path and owner. If it refuses the directory, check [ownership and permissions](./requirements.md#host-access). Keep the generated `.env` and `secrets/` files together with your protected [recovery material](../administration/backup-and-restore.md).

## 3. Start the map

```bash
openmapx services selected
openmapx compose release
openmapx compose release --status
```

Keep the default services and Tachyon if you selected it. The effective list includes the API, web app, PostgreSQL, Valkey (`redis` and `redis-control`), Traefik, `well-known` and Data Manager. You can [configure transit](../guides/transit-engines.md) later.

`compose release` pins the application images and generates the configuration. If the launcher and selected release differ, run the exact `openmapx --release sha256:… compose release` command it prints. Check that `--status` lists the selected images before proceeding. Use [Updates](./upgrading.md) for subsequent upgrades.

Start the database and API before checking Data Manager. Dependencies start automatically. Omit `traefik` if you excluded it for an external proxy.

```bash
openmapx services start postgis redis redis-control traefik api data-manager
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

If you installed Tachyon during setup, run `openmapx check` after startup. Verify that the loaded country and towns indexes match the files on disk. A request to install an index does not establish coverage. If you deferred the download, [prepare Tachyon and start the service](../guides/geocoders.md#prepare-a-country-index).

For hosted search [configure Photon Geocoding](../guides/geocoders.md) and review the saved account under **Approved source IDs**. Check **Geocoding → Configuration → Provider order**. To change a choice pinned by setup, edit or remove its environment override and apply the configuration again.

Search for a known street in your region. Check the credits under the suggestions, select a result and check its position. If nothing appears, check the provider's **Health** tab and [provider order](../guides/geocoders.md#pointing-the-app-at-your-geocoder).

## 6. Get directions

[Prepare a regional Valhalla graph](../guides/routing-engines.md#valhalla) covering the journey or [configure hosted basic directions](../guides/routing-engines.md#engine-request-budgets) and review the saved routing account under **Approved source IDs**. Directions stay unavailable until a compatible provider is ready.

Right-click a road on the map and choose **From here**. Right-click a point on a connected road, choose **To here** and select driving. Check that the map shows a route, credits and travel time.

Before relying on the instance, [make and verify a backup](../administration/backup-and-restore.md). Set up the host timers for [daily backups](../administration/backup-and-restore.md#set-up-the-host-timer) and for [restarting unhealthy services](../administration/monitoring.md#set-up-the-watchdog-timer).
