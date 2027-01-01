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

Both Mapillary integrations are off by default. Before enabling either one, review [Mapillary’s terms](https://www.mapillary.com/terms), especially sections 5, 11 and 12. Section 5 restricts use in connection with real-time navigation or route guidance. OpenMapX hides Mapillary coverage, closes its viewer and excludes its photos from nearby searches during guidance. The terms do not explicitly exempt separate browsing in an app that also offers navigation. Leave both integrations off if you cannot establish that your use is permitted.

For commercial use, check that your purpose qualifies under section 12, such as developing a product or providing services for clients. Do not resell Mapillary services without a separate written agreement. Use technical safeguards and staff procedures to prevent identification of people or vehicles behind blurs and reversal of blurring. Restrict access to prevent accidental disclosure. Notify [Meta’s incident team](mailto:vendor-incident@meta.com) of suspected unauthorized or unlawful processing as required by section 12.

1. [Register your application](https://www.mapillary.com/dashboard/developers). Use its own client token and keep it on the server.
2. In **Admin → Integrations**, enable the street-level viewer, nearby place photos or both. Enter the token under **Credentials** for each integration you use. If you set a provider order, include each provider you want to use. For environment overrides, use the [deployment example](https://github.com/OpenMapX/openmapx/blob/main/infra/docker/.env.example) and [apply the API configuration](../install/configuration.md).
3. Check a covered street and a place gallery separately. Look for the linked Mapillary logo, image link, photographer when supplied and license. If one view is empty, check its provider list, token and coverage. Start guidance and check that Mapillary coverage and nearby images disappear.

### Report or remove an image

Open the image link and use Mapillary’s reporting tools for a visible face, license plate or other sensitive material. If the tools are unavailable, send the image URL and a description to [Mapillary support](mailto:support@mapillary.com). Avoid circulating copies of the image.

If you operate the instance, disable both affected integrations while investigating. Clear the affected photo entries under [System → Cache](../administration/admin-panel.md) and purge any copies in your own proxy cache. You cannot recall copies already downloaded. After the source changes, check the original link and both views in a fresh session before restoring access. Leave the affected provider off if the image is still available.

## Privacy

The built-in providers deliver coverage, metadata and imagery through the instance's API. The provider can receive the area or image request from that server. A provider with direct browser downloads can require consent before opening an image or following an arrow to another source. Mapillary may receive requests for areas and image IDs and return capture locations, timestamps and photographer usernames. Its [privacy policy](https://www.mapillary.com/privacy) describes the controller by residence and possible processing in other countries, including the United States. Keep credits with the visible imagery.
