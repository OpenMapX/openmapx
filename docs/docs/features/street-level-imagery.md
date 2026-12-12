---
title: Street-level imagery
description: See which streets have photos and browse nearby images from Panoramax or Mapillary.
---

# Street-level imagery

Turn on **Street-level imagery** in [Layers](./map-layers.md). Lines show sequences of photos and dots mark individual images. Each provider has its own color. Choose a covered point, look around and follow the arrows to nearby images. A missing arrow can mean there is no suitable photo in that direction.

Check the capture date and license in the viewer. A shared image link can expire if the source removes the image. Photos on [place panels](./places.md) use separate integrations and may be available even without a coverage layer.

## Providers

Panoramax is enabled by default and needs no credentials. To use your own compatible instance, set `instanceUrl` in **Admin → Integrations** to its API endpoint, for example `https://photos.example.org/api`. Check the image licenses for that instance.

### Enabling Mapillary

Review [Mapillary's terms](https://www.mapillary.com/terms) before enabling it. Check the restrictions on real-time navigation and route guidance separately from the image license. The Mapillary viewer integration is off by default.

Enter the access token under **Credentials** for each integration you use. Enable the viewer explicitly. The place photo integration has its own setting. If you set a provider order, include each provider that should appear. For environment overrides, use the [deployment example](https://github.com/OpenMapX/openmapx/blob/main/infra/docker/.env.example) and [apply the API configuration](../install/configuration.md).

Test a covered street and a place separately. Check the effective provider list, token and coverage if just one view is empty.

## Privacy

The built-in providers deliver coverage, metadata and imagery through the instance's API. The provider can receive the area or image request from that server. A provider with direct browser downloads can require consent before opening an image or following an arrow to another source. Keep credits with the visible imagery.
