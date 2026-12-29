---
title: OpenMapX documentation
sidebar_label: Overview
description: Use an existing map, install OpenMapX on a Linux server, choose data providers or build an extension.
slug: /
hide_table_of_contents: true
---

# OpenMapX documentation

OpenMapX is a self-hosted map for finding places, getting directions and planning transit journeys. You can [try the map](https://openmapx.com) without setting up a server. Each installation has its own accounts, providers and geographic coverage.

<dl className="task-index">
  <dt>Use the map</dt>
  <dd>

[Find a place](./using-openmapx.md) [Plan a route](../features/directions.md) [Check departures](../features/public-transit.md#departures-stops-and-alerts) [Save places](../features/saved-places.md)

  </dd>
  <dt>Install</dt>
  <dd>

[Check requirements](../install/requirements.md) [Install OpenMapX](../install/getting-started.md) [Configure the instance](../install/configuration.md)

  </dd>
  <dt>Choose providers</dt>
  <dd>

[Configure providers](../administration/integrations-administration.md) [Search](../guides/geocoders.md) [Routing](../guides/routing-engines.md) [Transit](../guides/transit-engines.md) [Map tiles](../guides/map-tiles.md) [Built-in integrations](../guides/integration-directory.mdx) [Install extensions](../administration/community-extensions.md)

  </dd>
  <dt>Run an instance</dt>
  <dd>

[Check health](../administration/monitoring.md) [Manage services](../install/managing-services.md) [Back up and restore](../administration/backup-and-restore.md) [Update](../install/upgrading.md) [CLI reference](../developer/cli-reference.md)

  </dd>
  <dt>Develop</dt>
  <dd>

[Use the API](../developer/using-the-api.md) [Build an extension](../developer/building-an-external-extension.md) [Run locally](../developer/development-setup.md) [Contribute](../developer/development-setup.md#contribute)

  </dd>
</dl>

## Before you choose a server

The operator can read [synchronized account data](../features/accounts-and-privacy.md#who-can-read-synchronized-data), including your saved places. A hosted provider may receive your search terms, route endpoints or the area you view. Check the instance's privacy page for its operator and sources.

When you host OpenMapX, you can combine local engines with hosted providers. Start with the map and add regional data as you need it. [How OpenMapX works](./how-it-works.md) explains what runs locally and where requests go.

[Fix a problem or get help](./troubleshooting.md)
