<div align="center">

# OpenMapX

Self-hosted maps, search, directions, and public transit.

[![CI](https://github.com/OpenMapX/openmapx/actions/workflows/ci.yml/badge.svg)](https://github.com/OpenMapX/openmapx/actions/workflows/ci.yml) [![CodeQL](https://github.com/OpenMapX/openmapx/actions/workflows/codeql.yml/badge.svg)](https://github.com/OpenMapX/openmapx/actions/workflows/codeql.yml) [![Docker](https://github.com/OpenMapX/openmapx/actions/workflows/docker.yml/badge.svg)](https://github.com/OpenMapX/openmapx/actions/workflows/docker.yml)

[Documentation](https://docs.openmapx.org) · [Self-hosting](https://docs.openmapx.org/install/getting-started/) · [Contributing](CONTRIBUTING.md) · [Get help](SUPPORT.md)

</div>

OpenMapX is a web map you can host on your own Linux server. [Try the public map](https://openmapx.com) to look up an address, plan a route or check departures. Each instance chooses its own providers and regions.

## Run OpenMapX

[Check the requirements](https://docs.openmapx.org/install/requirements/) and [install OpenMapX](https://docs.openmapx.org/install/getting-started/) with Docker Compose. The guide covers the development channel for evaluation and how to use a named release when available. You can start with hosted map tiles and add local engines later.

- [Choose providers](https://docs.openmapx.org/administration/integrations-administration/) for search, routing, transit and map layers. Check [credentials and data sent](https://docs.openmapx.org/guides/integration-directory/) before enabling a source.
- [Check service health](https://docs.openmapx.org/administration/monitoring/), [back up and restore](https://docs.openmapx.org/administration/backup-and-restore/) or [update an instance](https://docs.openmapx.org/install/upgrading/).
- [Use the map](https://docs.openmapx.org/overview/using-openmapx/) and [troubleshoot missing results](https://docs.openmapx.org/overview/troubleshooting/).

The operator can read synchronized account data, including saved places. A hosted provider may receive location or search data even when you run your own instance. Review the [trust model](https://docs.openmapx.org/developer/user-data-trust-model/) and the instance's privacy page.

## Develop and extend

[Run the project locally](docs/docs/developer/development-setup.md) to work on OpenMapX. See [Contributing](CONTRIBUTING.md) for tests, translations and pull requests, or [the documentation workspace](docs/README.md) to edit the site.

- [Use the HTTP API](docs/docs/developer/using-the-api.md) from a client.
- [Write a built-in integration](docs/docs/developer/writing-an-integration.md) or [define a container service](docs/docs/developer/service-manifest.md) in this repository.
- [Build an external extension](docs/docs/developer/building-an-external-extension.md) in its own project. Install only trusted extensions. Their code can run inside the API or in visitors' browsers.

## License and community

The application uses AGPL-3.0-or-later. Selected libraries use Apache-2.0. Third-party code and data retain their own licenses. See [Licensing](LICENSING.md) for the full list and commercial licensing.

Read the [Code of Conduct](CODE_OF_CONDUCT.md) and [contributor agreement](CLA.md). Report vulnerabilities privately through [Security](SECURITY.md).
