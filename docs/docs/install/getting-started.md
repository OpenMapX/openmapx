---
title: Getting started
description: Deploy the OpenMapX application, create the first administrator, and add a regional backend.
sidebar_position: 2
---

# Getting started

These steps deploy OpenMapX on one Linux host using release images and generated
Docker Compose configuration, without a source checkout. Complete the
[requirements](./requirements.md) first. Run commands in the instance directory
as the account that runs the stack, with access to the local Docker daemon.

The first deployment starts the default application services. Optional engines
can be added after you have signed in and checked the application.

## 1. Install the launcher

The host's `openmapx` command is a launcher: a small shell script that runs the
CLI of an OpenMapX release image in a container. Download the `openmapx` asset
and `SHA256SUMS` of the release you install from its GitHub release page, check
the launcher against `SHA256SUMS`, and install it:

```bash
sha256sum --check --ignore-missing SHA256SUMS
sudo install -m 0755 openmapx /usr/local/bin/openmapx
```

The launcher's container mounts the Docker socket, the instance directory and
the working directory, and runs as the owner of `infra/docker/state`, or of the
instance directory before `state` exists; it refuses any other caller than that
account or root. Before the first configuration exists it runs the release image
it was produced for; afterwards, the image the current configuration names, so
an update changes the CLI with it. A later release's launcher replaces it with
`openmapx launcher print > openmapx.new && sudo install -m 0755 openmapx.new /usr/local/bin/openmapx`
([Replacing the openmapx launcher](./upgrading.md#replacing-the-openmapx-launcher)).

For development from a source checkout, run the same commands as
`pnpm openmapx` from the repository root instead; see
[Development setup](../developer/development-setup.md).

## 2. Create the instance directory

The instance directory holds the deployment's configuration, state, data and
backups. Create it for the account that runs the stack (here `openmapx`; a
service account cannot create a directory under `/srv` by itself), then let the
launcher lay it out:

```bash
sudo install -d -o openmapx -g openmapx /srv/openmapx
cd /srv/openmapx
sudo -u openmapx openmapx init .
```

The account that runs `openmapx init` needs access to the Docker socket, for
example through the `docker` group, since the launcher starts a container.
`sudo openmapx init .` works as well: the launcher runs the CLI as the
directory's owner.

`openmapx init` runs in the directory it names, which must already exist and
must not belong to root. It creates `infra/docker` with its `state`, `data`,
`secrets`, `backups`, `overrides` and `catalog-pins` directories and writes
`infra/docker/.env` (mode `0600`) from the release's `.env.example`, with
`OPENMAPX_HOST_DIR` (the directory's real path), `UID` and `GID` of its owner
and `DOCKER_GID`, the group of `/var/run/docker.sock`, already set. When it
cannot read that group it refuses and writes nothing; create `.env` by hand
with `DOCKER_GID` set to `stat -c %g /var/run/docker.sock` and run
`openmapx init . --no-env`. It refuses an existing `.env`, and a directory
whose path holds whitespace, control characters or any of
``# $ " ' ` \ : ,``, which `.env` cannot hold. `--no-env` creates the
directories only, for a host being rebuilt from a backup.

Later commands find the instance from any directory inside it, or from
`OPENMAPX_ROOT_DIR`. Under the launcher, every path a command takes must lie in
the instance directory or the working directory, the two directories the
launcher mounts.

## 3. Configure your environment

Edit `infra/docker/.env` before rendering. Supply these values:

| Setting                | Value to provide                                   |
| ---------------------- | -------------------------------------------------- |
| `DOMAIN`               | Public hostname pointing to this host              |
| `ACME_EMAIL`           | Certificate contact email                          |
| `POSTGRES_PASSWORD`    | Unique database superuser password, 24+ characters |
| `BETTER_AUTH_SECRET`   | Unique signing secret, at least 32 characters      |
| `TRANSITOUS_COUNTRIES` | Explicit country codes, for example `de`           |

Check that `DOCKER_GID` is the group of `/var/run/docker.sock`
(`stat -c %g /var/run/docker.sock`) and that `OPENMAPX_HOST_DIR` is the instance
directory.

Generate a separate value for each secret with `openssl rand -hex 32`. The
renderer rejects known placeholders and weak database/application secrets.
Do not reuse the database username as its password. The API and data-manager do
not use the superuser: the render generates their own database passwords in
`infra/docker/secrets/` (see [Database roles](./configuration.md#database-roles)),
together with each data-manager caller's token and the API's secrets key
`secrets-key`, which encrypts the credentials and secret settings saved in the
admin panel. Do not set `OPENMAPX_SECRETS_KEY`; its former 64-character hex
format is not accepted.

`UID` and `GID` name the deployment's user: the stack's own containers
(`api`, `ops-agent`, `data-manager`, the MOTIS and Transitous services)
run as `UID:GID` and own the files they write. `openmapx init` sets them to
the instance directory's owner; in a development checkout the first render
writes them from the checkout's owner. Only the host CLI writes them; the
operations agent and the admin panel read them and never change `.env`. Change
them only to run the stack as another account, and run renders as that
account; a render refuses to run as any other uid, and refuses a directory root
owns. A
root-only Docker credentials directory will not be readable by that user;
configure `OPENMAPX_DOCKER_CONFIG_DIR` accordingly if needed. Those credentials
reach only the pulls of built-in images: community extensions' images are
pulled without credentials and must be publicly pullable.

The default regional transit policy requires countries or an explicit feed
allow-list at data-manager startup, even without MOTIS. Setting countries does
not enable a transit engine. For a first deployment without local transit, set
`TRANSITOUS_SYNC_CRON=disabled` to avoid scheduled preparation until you configure
it; see [Transit engines](../guides/transit-engines.md).

Point DNS at the host and allow TCP 80 and 443 through the firewall for bundled
Traefik and its ACME HTTP challenge. UDP 443 enables HTTP/3. If another proxy
already owns these ports, configure the
[external proxy](./managing-services.md#behind-an-existing-reverse-proxy) first.
Do not publish a nonworking IPv6 address.

See [Configuration](./configuration.md) for optional settings and provider keys.
The CLI loads `.env` into its process; it does not export those values to your
shell. Use a literal hostname in shell examples such as `curl`.

## 4. Enable a minimal set of services

Inspect the default selection:

```bash
openmapx services selected
```

It includes API, web, PostGIS, Valkey, proxy, well-known files, data-manager,
ops-agent, and the private Transitous runner. Leave it at this selection for the
first boot. Hosted feature providers may need credentials after startup; the
default geocoding chain uses MapTiler.

For optional engines later, use `services enable <id>`. The command retains the
existing roots and adds dependencies. A manually supplied selection replaces
the defaults, so do not copy a file containing only optional engines.

## 5. Render the compose stack

```bash
openmapx compose release
openmapx compose release --status
```

`compose release` resolves the release and renders the first configuration
generation pinning it. Render takes the services' files from the pinned release.
If the launcher started in a different image, rendering stops. Run the printed
`openmapx --release sha256:… compose release` command with the full manifest
image digest to use the selected release's service files. If a release is
already pinned, retry the original command without `--release` so the launcher
uses that pin.
Render creates platform secret files and a configuration generation under
`infra/docker/state/ops-agent/configuration/generations/`. The
`infra/docker/state/ops-agent/configuration/current` pointer selects the generated Compose
file and hardlink plan. Keep these deployment files; do not edit generated YAML.

The generation's compose file pins the complete application image set, and the
generation keeps the release manifest beside it. Later renders keep those pins.
If the registry cannot be reached, restore access before continuing. `--status`
reports the applied configuration's pins; it does not inspect running containers. See [Upgrading](./upgrading.md) for channel and pin
changes.

## 6. Bring up the infrastructure first

```bash
openmapx services start postgis redis traefik api data-manager
openmapx services status
curl --fail --silent --show-error http://localhost:4000/status
```

The command starts declared dependencies, including ops-agent and the private
runner. Data-manager needs the database schema that API startup migrates.
Its status response should include `"ok": true` and `"dataDir": "/data"`.
Use `DATA_MANAGER_HOST_PORT` if you moved its loopback port.

If startup fails, inspect the affected service:

```bash
openmapx services logs ops-agent --tail 100
openmapx services logs api --tail 100
openmapx services logs data-manager --tail 100
```

Correct missing secrets, socket access, instance directory permissions, or transit scope
before retrying. If you configured an external proxy, omit `traefik` from the
start command because it is excluded from that selection.

## 7. Download source data

Source downloads are needed only for local engines. For a regional OSRM router:

```bash
openmapx services enable osrm
openmapx data download osm europe/germany
```

Set `OPENMAPX_REGION=europe/germany` to reuse this default in later download and
build commands. The source is stored under `infra/docker/data/osm/`.

Hosted-only deployments can skip this step. TileServer GL and offline packages
also need `data download fonts`; transit preparation has additional prerequisites
in [Preparing data](./preparing-data.md).

## 8. Build prepared artifacts

For the optional OSRM router:

```bash
openmapx services build osrm --region europe/germany
```

This prepares the graph, renders configuration, and links its output. An existing
OSRM consumer must be stopped before rebuilding. The build refuses planet input.

Use explicit service IDs. `services build-all` builds **every installed buildable
service**, including unselected engines. It is not a shortcut for building only
the small stack chosen here.

## 9. Apply the hardlink plan

```bash
openmapx data link
```

This renders and applies producer-to-consumer hardlinks under
`infra/docker/data/`. Build and start commands also apply them. Producer and
consumer directories must share a filesystem; derived indexes still occupy
additional disk space.

:::note[`data link` with prepared data]
Data-manager makes the links inside its container, so a plan with links to make
or prune needs it running; with no prepared data there is nothing to link. While
another data job or a configuration change runs, `data link` fails with a message
to retry, and `compose up` warns and starts the stack anyway; run
`openmapx data link` once it has finished.
:::

## 10. Bring up the full stack

```bash
openmapx compose up
openmapx services status
```

This starts all services in the current selection with the release pins of the applied configuration.
With prepared data from steps 7 and 8, it stops on the `/link` refusal described
in step 9; start the stack with `services start` and the service ids instead.
If you added a first-import engine such as Nominatim or Valhalla, expect a long
preparation period and monitor its logs. Start heavy engines individually if
concurrent imports would exceed the host's capacity.

Open `https://your-domain`. Confirm the application loads with a valid
certificate. Certificate failures usually require checking DNS, inbound port 80,
proxy routing, and Traefik logs.

## 11. Create your first admin user

Sign up in the web application, then promote that account:

```bash
openmapx users promote you@example.com
```

If email is not configured and sign-in is waiting for verification, verify your
bootstrap account from the host:

```bash
openmapx users verify you@example.com
```

Sign in and open `/admin`. Configure email delivery for later users. Choose your
geocoding provider, provider credentials, and other integrations there. The
bundled style uses keyless OpenFreeMap vectors when no local tiles or MapTiler
key is configured; satellite imagery and other features have separate needs.

Verify a search and route within your prepared coverage. A healthy container
alone does not establish that the data or provider configuration works.

## Where to go next

- [Configuration](./configuration.md) for secrets, host wiring, and overrides.
- [Managing services](./managing-services.md) for selection and lifecycle commands.
- [Preparing data](./preparing-data.md) for engine-specific preparation.
- [Upgrading](./upgrading.md) for backups, image selection, and recovery.
