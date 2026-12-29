---
title: Offline maps and navigation
description: Download map areas to this device, search them without a connection and continue a ground route planned online.
---

# Offline maps and navigation

Download an area while online to keep its map available on this device. Without a connection you can [search the area](#search-downloaded-areas) by name, address and category and continue a ground route that was planned online. Offline mode does not provide new route planning, arbitrary rerouting, live traffic, live transit, or network-backed overlays.

Your instance must provide compatible self-hosted map data and use the OpenMapX style. A deployment using MapTiler's complete hosted style cannot prepare these packages. If downloading is unavailable, ask the operator to check [the map-tile setup](../guides/map-tiles.md).

## Download an area {/* #what-a-package-contains */}

1. Sign in and open **Offline maps** in the main menu.
2. Choose **Download a new area**, find or move the map to the area, and select the zoom range. You download what the map shows. If your server's map covers only a part of that, only this part is downloaded. Give the area a name you will recognize.
3. Choose **Start download**. Preparation and download need a network connection; wait until the area is ready before depending on it.
4. Review the area and its coverage. Downloading a nearby region does not cover an entire journey or every zoom level.

If you pause while the server is preparing the area, keep the dialog open and choose **Resume** to check the same request. Closing the dialog and submitting the area again counts as another request.

Preparation has per-account and IP limits. If OpenMapX says that there were too many requests, wait ten minutes. The server has queue and storage limits, and a large area can need more space than the device has available.

## Manage local storage {/* #download-and-storage-guarantees */}

The offline list lets you inspect areas, resume an interrupted download where possible, and remove areas you no longer need. A package becomes ready only after its archive and required map assets pass validation. Missing or corrupt local data must be downloaded again.

In the phone app, downloaded areas and map fonts are stored per server in native app storage (excluded from cloud backup) rather than browser caches, so they survive clearing website data. Switch back to the server you used for the download to find its areas. Switching servers does not move or erase downloads, and one server cannot read another server’s downloads. If a stored archive is missing or damaged, it is excluded from the map and shown with an error in **Offline maps** so you can download it again.

If the app cannot read a download’s details, **Offline maps** lists the area by a short identifier and shows its size when known. Update the app, return to the same server and choose **Check again**. A compatible version can open a download saved by a newer app. The files take up storage while you wait. To discard them, choose **Remove** for that area and confirm. Removal deletes the local files, including any unfinished download.

### Open the phone app offline

Once you have downloaded an area, the Android app also opens the full map without a connection. Like [a browser](#browser-storage), it saves a copy of OpenMapX for this, about 15 MB for each server with a downloaded area. Before you lose reception, check that **Offline maps** says that you can also search your areas then.

On an iPhone, or if there is no copy that works, the app opens its built-in map when the selected server cannot load. Choose a downloaded area at the top to move to it. If the list is empty, check **Servers**. **Offline options** opens the recovery controls and diagnostics. Choose **Try again** when the server is available to return to the full map.

You need a connection to download new areas. Losing signal while the full map is open leaves that page in place.

During a trip, the phone keeps guiding you. If tracking has stopped, choose **Resume** to start it again or **End navigation** to finish the trip. Drag the map to look around and use **Recenter** to follow your position again.

### Browser storage

Once you have downloaded an area, the browser also opens OpenMapX without a connection, whether you installed it as an app or not. Right after the download it saves a copy of the app, about 15 MB, and renews it when you open OpenMapX with a connection. Before you lose reception, check that **Offline maps** says **OpenMapX opens in this browser without a connection**. If the copy could not be saved, free some space and choose **Try again**. An instance that asks for a sign-in before it shows the map cannot be saved. Removing the last area removes the copy.

Without a connection the map opens on a downloaded area, and you can search your areas. You appear signed out until you are back online, and settings and shared links do not open. A route you planned stays only in the tab where you planned it, so keep that tab open.

Without a downloaded area, a browser cannot open OpenMapX offline. Open it before you lose reception and keep the tab open.

If you cannot remove an area, check whether another tab is downloading it. Wait for the download to finish or choose **Pause** in that tab, then try removing the area again.

Browser downloads belong to this browser and device. They are not synchronized through your account, and clearing site data can remove them. Signing out leaves already-downloaded areas available locally. On a shared device, remove those areas separately if you do not want them retained. Browser storage can be evicted under storage pressure; use **Protect offline storage** where available and check your areas before a trip.

### Recent map data

**Remember recent map data on this device** is off by default. You can turn it on in **Storage** or when downloading an area. It keeps recently viewed 3D landmark models for up to 30 days and map cells for up to 7 days. These can reveal which areas you viewed. You can download an area with this setting off.

Cached models do not guarantee coverage. Turn the setting off to clear the cache, or use **Storage → Clear recent map data**. Clearing applies across tabs and can take up to 30 seconds. If it fails, close all OpenMapX tabs, reopen the app and clear again. Remove downloaded areas, [recent searches](./search.md#clear-recent-searches) and [offline saved places](./saved-places.md#lists-and-labels) separately.

Deleting your account also cancels pending saves of offline labels and lists in other tabs. If device cleanup fails, the app shows a warning even if you have already signed out.

### Use several areas {/* #rendering-one-or-many-areas */}

Compatible ready areas appear together on the same map, including adjacent and overlapping downloads. The map keeps the configured OpenMapX light or dark presentation. A package's coverage and zoom range still limit the detail available at a particular location.

## Search downloaded areas

When the connection is gone, type in the search bar as usual. Results come from the names on your downloaded maps: towns and districts, streets, addresses, stops, shops, sights and other places. Towns are found in all your areas, everything else only around the visible map. To search farther away, add the town, as in `Hauptstraße 5 Potsdam`, or move the map there.

- **What is missing:** a house number appears only if the map has it as you typed it, for example `12a` or `12/3`. Otherwise you get the street. Postcodes are not on the map, so type the town instead. Places the map does not name cannot be found by name, and there are no opening hours.
- **Categories:** choose one above the map or in the search bar, as in `restaurants`. The list covers the visible map, up to 8 km around its middle. Without a connection you are only offered categories that the downloaded maps show, including gas stations and EV charging. The maps do not know opening hours, prices, plug types or whether a place is open to everyone, so allow for a second choice before you drive to one.
- **First search:** the app reads the names from a new area once, right after the download or at the first search without a connection. The search bar shows the progress. The part closest to the map comes first, so you can choose a result before it finishes. The names stay on this device and are deleted with the area.
- **Enter:** opens a clear match when all your areas have been searched. For an address, type the whole street name and the number, with the town if you like, as in `Torstraße 3 Berlin`. In other cases Enter highlights the first result: while an area is still being read or cannot be read, and when an address contains something the map does not have, such as a postcode. Press Enter again or tap the result to open it. When you choose a trip stop on a phone, Enter waits until all areas have been read and then does the same.
- **Privacy:** the search itself runs on this device. While the device has no connection, nothing you type is sent. If the device is connected but the server does not answer, the app keeps asking the server, so the text you type is still sent. Text that is in the search bar when the connection returns goes to the server as usual.

The phone app's [built-in map](#open-the-phone-app-offline) has no search.

## Continue a route offline {/* #offline-navigation */}

Plan the ground route online and download the coverage you need before leaving connectivity. The browser can save one trip, by road or by public transport, for up to 24 hours when it knows which account is active or that you are signed out. After a reload, it checks that you are still using the same account or are still signed out before asking you to resume. If the check cannot finish offline, reconnect to resume. Changing accounts during guidance leaves the route running.

While offline, the existing route geometry, maneuvers, progress, and voice guidance can continue. The interface distinguishes a downloaded map from a route line without downloaded map coverage. It does not request a new route, live incidents, or faster-route proposals.

If you leave the route, offline mode cannot calculate an arbitrary replacement. When the connection returns and you are still off the route, OpenMapX plans a new one. Removing an area also removes that area's map coverage from the continuation view.

## Sources and credits {/* #source-and-attribution-boundary */}

Packages use the instance's self-hosted OpenMapX tile and glyph inputs. They do not download a hosted MapTiler dataset. Their credits identify their own map data and style sources, independently of whichever hosted source the online map uses.

Developers and operators can read [Offline map packages and route snapshots](../developer/offline-maps.md) for preparation quotas, immutable manifests, validation, storage, and cache boundaries. For download problems, see [Troubleshooting](../overview/troubleshooting.md#downloaded-maps-are-unavailable-offline).
