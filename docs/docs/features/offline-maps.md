---
title: Offline maps and navigation
description: Download map areas, check that they open without a connection, search them and follow a route planned online.
---

# Offline maps and navigation

Download an area on the device you'll take with you. You can view the map, [search downloaded places](#search-downloaded-areas) and [follow a route](#offline-navigation) you started online. You need a connection to plan or change a route, get live traffic and transit updates or load online layers.

## Download an area {/* #what-a-package-contains */}

1. Sign in and open **Offline maps** in the main menu. Choose **Download a new area**.
2. Find the area or move the map. Set the zoom range, check the size estimate and name the area. The download covers the visible area where the server has map data.
3. Choose **Start download**. Stay online until the area says **Ready**. Keep the app open while it saves a copy for offline use.
4. Before leaving, disconnect briefly. Open the map, zoom in along the journey and try a search. On a phone, check [which map opens](#open-the-phone-app-offline).

If you pause while the server is preparing the area, keep the dialog open and choose **Resume** to check the same request. Closing the dialog and submitting the area again counts as another request.

If downloads are unavailable, ask the operator to check [local map data and the OpenMapX style](../guides/map-tiles.md). The complete MapTiler hosted style does not support downloads.

If you hit a request limit, wait ten minutes before trying again. If space is tight, try a smaller area or lower the maximum zoom.

### Use several areas {/* #rendering-one-or-many-areas */}

Adjacent and overlapping areas appear together. Detail depends on the zoom levels you downloaded. A route line alone doesn't mean the map underneath is available.

## Open the phone app offline

**Android.** Check for “When you open the app without a connection, you can also search your areas.” in **Offline maps**. The app saves about 15 MB per server with downloaded areas to open the full map.

**iPhone, or Android without a working copy.** When the server cannot load, the built-in map opens. Select an area at the top. If none appear, check **Servers**. This simpler map has no search. Choose **Offline options** for recovery and diagnostics, then **Try again** when the server is back.

Losing signal leaves an open map in place. Guidance can continue. If tracking has stopped, choose **Resume** or **End navigation**. Drag to look around and use **Recenter** to follow your position.

## Browser storage

After a download, check **Offline maps** for “OpenMapX opens in this browser without a connection.” The browser saves about 15 MB for the app, even if you haven't installed it. If saving fails, free space and choose **Try again**. A server that requires sign-in before showing the map cannot be saved this way.

Open the home page offline to start on a downloaded area. You'll appear signed out until you reconnect. Settings and shared links need a connection. Keep a tab with a planned route open. Without a saved copy of the app, keep the map open too. Removing the last area removes the copy.

## Search downloaded areas

Type in the search bar as usual. The first time you use a new area, OpenMapX reads names from the map, nearest first. You can choose a result while the progress indicator is visible. The names stay on this device and are removed with the area.

- **Places.** Towns come from all downloaded areas. For streets, shops, stops and sights, move the map closer or add the town, as in `Hauptstraße 5 Potsdam`.
- **Addresses.** Type the full street name and exact number, including suffixes such as `12a` or `12/3`. Leave out postcodes. If a number is missing or ambiguous, try the street.
- **Categories.** Choose a category above the map or search for one, such as `restaurants`. Results cover the visible map up to 8 km from the centre. Check opening hours, prices, access and charger compatibility elsewhere. The map doesn't have these details.

**Enter** opens a clear match after all areas have been searched. Otherwise it highlights the first result. Press again or tap to open it. For a trip stop on a phone, **Enter** waits for the areas to load first.

**Privacy.** Searches stay on the device while disconnected. If the device is online but the server is down, OpenMapX keeps sending your query while showing local results. Text left in the search bar goes to the server when you reconnect.

## Continue a route offline {/* #offline-navigation */}

Start guidance online. On a ground route, the route line, turns, progress and voice guidance can continue without reception. If you stray, OpenMapX tries to replan when you reconnect and are still off route.

A browser can keep one road or transit trip for up to 24 hours once it knows your sign-in state. After a reload, it must confirm the same account or signed-out state before offering **Resume route**. Reconnect if that check cannot finish. Changing accounts during guidance leaves the trip running but ends [arrival sharing](./directions.md#share-your-arrival).

## Manage local storage {/* #download-and-storage-guarantees */}

Downloads belong to this device. Signing out leaves them available to anyone using it. On a shared device, remove them separately. In **Offline maps**, resume an interrupted download where possible or remove an unwanted area. Download missing or damaged data again.

**In a browser**, clearing site data or running low on storage can remove areas. Choose **Protect offline storage** where available. If removal fails, wait for a download in another tab to finish or choose **Pause** there first.

**In the phone app**, areas and fonts stay in private storage outside cloud backups. Clearing website data leaves them intact. Switching servers keeps areas separate. Switch back to access them. [Removing a server](../developer/mobile-architecture.md#instances) deletes its native downloads.

If a phone lists a short identifier instead of a name, update the app, return to that server and choose **Check again**. Unreadable files still occupy space. **Remove** deletes the files, including any unfinished download, after confirmation.

### Recent map data

**Remember recent map data on this device** is off by default and optional for downloads. Enable it in **Storage** or when downloading an area. Cached 3D models can remain for 30 days and map cells for seven. They can reveal areas you viewed and provide no guarantee of coverage.

Turn the option off or choose **Storage → Clear recent map data**. Allow 30 seconds for other tabs. If clearing fails, close all OpenMapX tabs, reopen and try again. Manage downloaded areas, [recent searches](./search.md#clear-recent-searches) and [offline saved places](./saved-places.md#lists-and-labels) separately.

Signing out, switching accounts or deleting your account cancels pending saves of the previous account's offline labels and lists in other tabs. Watch for device cleanup warnings, even after sign-out.

## Sources and credits {/* #source-and-attribution-boundary */}

Each area carries credits for its own map data and style. Downloads use the server's local tiles and fonts, independently of the online map provider. See [download troubleshooting](../overview/troubleshooting.md#downloaded-maps-are-unavailable-offline) or [package preparation and storage limits](../developer/offline-maps.md).
