---
title: Install OpenMapX
description: Start the default Docker services on Linux, open the map and set up your first administrator.
---

# Install OpenMapX

Run a map on a [Linux server](./requirements.md). This walkthrough uses the `main` development channel for evaluation and OpenFreeMap for tiles and fonts. OpenFreeMap receives visitors' IP addresses and the areas they view. If requests must stay on your network, [prepare local tiles](../guides/map-tiles.md).

**Anyone who can reach the site can use the map.** For a private instance, [restrict access before startup](./requirements.md#private-access). Blocking TCP alone leaves HTTP/3 exposed.

Use a fresh x86-64 host with Docker Engine, `docker compose`, curl and OpenSSL. Keep pre-beta databases and backups separate. To recover a compatible installation, [rebuild from its backup](../administration/rebuild-instance.md).

Point a hostname at the server. Publish an IPv6 address only if it works end to end. Traefik needs TCP ports 80 and 443 for public HTTPS. If those ports are taken or certificate validation cannot reach port 80, [use your existing proxy](./managing-services.md#behind-an-existing-reverse-proxy).

## 1. Install the launcher

Use a non-root account with sudo and access to `/var/run/docker.sock`. Work in a private directory. The launcher gives its CLI image access to Docker, the instance and your working directory. Use only a trusted image. Stop if a command fails.

```bash
mkdir -m 700 "$HOME/openmapx"
cd "$HOME/openmapx"
```

<details>
<summary>Using a named release? Install its launcher and skip the development image below.</summary>

Check [GitHub Releases](https://github.com/OpenMapX/openmapx/releases) for a version that supports a clean install on this host. Download `openmapx` and `SHA256SUMS` from that release into this directory. Read its `INSTALL.md`.

```bash
sha256sum --check --ignore-missing SHA256SUMS
```

Only after `openmapx: OK`, run `sudo install -m 0755 openmapx /usr/local/bin/openmapx`. Continue at step 2 with the exact release tag, including the leading `v`.

</details>

For evaluation, pull the CLI and install the launcher for that image digest.

```bash
tag=ghcr.io/openmapx/cli:main
docker pull "$tag"
image=$(docker image inspect --format '{{index .RepoDigests 0}}' "$tag")
docker run --rm --entrypoint /sbin/tini "$image" -- \
  node /app/packages/cli/dist/cli.mjs \
  launcher print --image "$image" > openmapx.new &&
  grep -Fx "BOOTSTRAP_IMAGE='$image'" openmapx.new &&
  sudo install -m 0755 openmapx.new /usr/local/bin/openmapx
```

Check that `BOOTSTRAP_IMAGE` starts with `ghcr.io/openmapx/cli@sha256:`.

## 2. Configure the instance

In the same directory, run the setup wizard as the deployment account.

```bash
openmapx init . --guided
```

For a first map, enter `openfreemap` for **Map** and `later` for both **Search** and **Routing**. Answer `n` to **Famous places** to skip the monthly Wikidata download. Under **Online services**, press Enter to switch on the recommended weather, photos and other free services, or answer `none`. Review the settings and enter `y` to create the instance. You can [set up providers later](#5-try-a-search).

<details>
<summary>Choose search or routing now, use local tiles or script the install</summary>

[Review the setup choices and download permissions](./configuration.md#initial-provider-choices) before answering the prompts. For a scripted installation use the [CLI flags](../developer/cli-reference.md#init) instead of `--guided`. If a download failed after setup wrote the configuration, [resume the transfer](./configuration.md#resume-an-interrupted-index-download) without running `init` again.

</details>

The wizard creates `infra/docker/.env` and starts no services. Its values override Admin settings. If setup refuses the directory, check [ownership and permissions](./requirements.md#host-access).

Generate two private values.

```bash
openssl rand -hex 32
openssl rand -hex 32
```

Edit `infra/docker/.env`. Set `POSTGRES_PASSWORD` to the first value and `BETTER_AUTH_SECRET` to the second. Replace or add these settings, using your hostname and certificate contact. For a named release, substitute its tag for `main`.

```dotenv
OPENMAPX_RELEASE=main
DOMAIN=maps.example.org
ACME_EMAIL=admin@example.org
```

## 3. Start the map

```bash
openmapx services selected
openmapx compose release
openmapx compose release --status
```

Keep the default services for this example. Check that the release lists the selected images. If the launcher and release differ, run the exact `openmapx --release sha256:… compose release` command shown, then check `--status` again.

Start the database, caches, proxy, API and Data Manager. Omit `traefik` if you excluded it for an external proxy.

```bash
openmapx services start postgis redis redis-control traefik api data-manager
openmapx services status
curl -fsS http://127.0.0.1:4000/status
```

Repeat the status request until you see `"ok": true` and `"dataDir": "/data"`. Data Manager waits up to five minutes for database migrations. If it stays unavailable, [check the logs before retrying](../overview/troubleshooting.md#first-installation-failed).

Start the remaining services, including the web app.

```bash
openmapx compose up
openmapx services status
```

Open `https://maps.example.org` with your hostname. Check the certificate and zoom in until streets appear. For a private instance, verify that both the site and `/api/status` are inaccessible from outside the allowed network.

If HTTPS fails, check DNS, incoming port 80 and `openmapx services logs traefik --tail 100`. If the page opens without streets, check [map tiles](../guides/map-tiles.md).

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

Keep `.env` and `secrets/` with your [protected recovery material](../administration/backup-and-restore.md). Make and verify a backup before relying on the instance. Set up the host timers for [daily backups](../administration/backup-and-restore.md#set-up-the-host-timer) and [service recovery](../administration/monitoring.md#set-up-the-watchdog-timer).

## 5. Try a search

[Choose a geocoder](../guides/geocoders.md) to search by name or address. If setup installed Tachyon, run `openmapx check` and confirm the loaded country and towns indexes match the files on disk. For hosted search, [configure the account](../guides/geocoders.md#hosted-search).

Search for a street you know. Check the credits under the suggestions, select a result and check its position. If nothing appears, check the provider's **Health** tab and [provider order](../guides/geocoders.md#pointing-the-app-at-your-geocoder).

## 6. Get directions

[Prepare a regional Valhalla graph](../guides/routing-engines.md#valhalla) covering your journey or [configure hosted directions](../guides/routing-engines.md#engine-request-budgets). For buses and trains, [choose a transit provider](../guides/transit-engines.md).

Right-click a road on the map and choose **From here**. Right-click a point on a connected road, choose **To here** and select driving. Check that the map shows a route, credits and travel time.
