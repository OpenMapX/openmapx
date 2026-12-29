---
title: Saved places
description: Save places to lists, label your Home and Work, import places from files, and export lists as GPX, GeoJSON, or KML.
sidebar_position: 8
---

# Saved places

Sign in, open a [place card](./places.md) and choose **Save**. Choose a list, then open **Saved** from the main menu to find it on any device where you sign in.

For journeys with several stops or route preferences, [save a trip in Directions](./directions.md#save-a-trip). Find it under **Saved → Trips**. Trips stay separate from place lists and their shared links.

## Lists and labels

In **Saved → Lists**, choose **Favorites**, **Want to go**, **Starred places** or create a list with a unique name and an emoji. Open a list to see all its places on the map, add or remove places and write notes. In a note, **Enter** saves and **Shift+Enter** starts a new line. Each account can have 500 lists, including the built-in ones, and 50,000 saved places across them. Remove items to make room if you reach a limit.

In an open list, the overflow (⋮) menu of a place moves the place to another list, with its note, or removes it from this one.

Choose **Add label** on the place's **Overview** tab to set **Home**, **Work** or another label. Find these under **Saved → Labeled** and near the top of [search](./search.md). A new label replaces the old one only when the change succeeds.

OpenMapX recognizes a saved place by its original ID, an OpenStreetMap element or an Overture Maps feature ID (GERS). For example, an Overture restaurant with the same OpenStreetMap ID as your saved restaurant shows as saved. Two branches stay separate even if they share a brand or social account. Pins without a provider ID match by their coordinates.

Lists and labels keep your selected coordinates and your own label or note so you can [reopen the place](./places.md). OpenMapX keeps names, addresses, identifiers and source credits where allowed. If a source disappears or restricts use, some details may be missing when you open, share or export a list. A provider ID you can reopen privately may be missing from a shared link.

If OpenMapX cannot read a saved place or label, you can still use the other entries. The affected entry keeps its coordinates and your note or label. Download your account data to recover the original record before deleting it.

To keep a local copy, turn on **Settings → Map → Offline saved places**, then open the lists you need while online. This is off by default. Anyone using this browser offline or while it checks your session may see the last copy, including labels, notes and coordinates. Leave it off on shared devices.

Once the session check finishes, only the signed-in account can use its copy. Turning off **Offline saved places** or signing out while connected removes the local copy. Your lists and labels remain in your account. Reconnect before retrying failed edits.

## Importing places

In **Saved → Lists**, choose **Import** and select one or more files. To add places to a particular list, open that list and choose **Import places…** from its overflow (⋮) menu. Review each detected list, edit its name, and choose a new list or an existing destination before importing. OpenMapX skips duplicates using the same IDs it checks when you save a place. If either place lacks an identifier, it checks for the same name and nearly identical coordinates.

Supported formats are:

- **Google Takeout ZIP**, individual saved-list **CSV**, and **Saved Places.json** from both older and current exports. Unrelated archive contents, including reviews, are ignored.
- **KML** and **KMZ** bookmarks, including every KML file inside a KMZ. Folders remain together in their document's list. A KML that only links to online data must be exported again without the **keep data up to date** option.
- **GPX waypoints** (favourites). Tracks and routes are ignored. A GPX containing several waypoint groups becomes one list per group.
- **GeoJSON Point features**, with names, descriptions, and addresses.
- **CSV** with latitude and longitude columns (`lat`/`latitude`/`y` and `lon`/`lng`/`long`/`longitude`/`x`), optionally a name/title, note/description/comment, and address. Coordinates are decimal degrees with a decimal point or a decimal comma. Rows without usable coordinates are left out, and the review shows how many. Save a table from a spreadsheet as **CSV UTF-8** where it is offered: a plain CSV can lose letters that Western European languages do not use. When you open a CSV directly, OpenMapX uses these coordinates even if the file also has **Title** and **URL** columns.

In [Google Takeout](https://takeout.google.com/), deselect unrelated products. Include **Saved** and, for older starred places, **Maps (your places)**. Download the ZIP and open it directly in OpenMapX. Your Google account can use any language. Check the proposed destination for each list. The importer skips empty lists and unrelated items.

Files are read in your browser. To locate missing or approximate points, OpenMapX can send place names, addresses and nearby locations to the instance's geocoder. The importer does not contact Google directly. Review the saved source credits and location quality before confirming.

- **Ready** places have coordinates or a geocoder match.
- **Approximate** locations are unverified estimates. Include them only if that uncertainty is acceptable.
- **Not found** places are skipped. Expand the count to see their names.

Each file and its expanded contents may be up to 200 MiB with at most 10,000 archive entries. The app sends up to 2,000 places or 8 MiB per batch, whichever comes first. A batch that would exceed an account limit fails as a whole. Large imports can pause and resume automatically. Closing the import or switching accounts cancels pending work. Check the summary before trying again because accepted batches stay saved.

## Exporting a list

Under **Saved → Lists**, open the list's menu (⋮). Choose **Export as GPX** for a GPS device, **Export as GeoJSON** for GIS software or **Export as KML** for Google Earth. The file takes the list's name, for example `favorites.gpx`. Export one list at a time. Labels such as Home and Work are excluded.

The file contains coordinates, notes and any available names and addresses. GPX and KML include addresses and notes in descriptions. All three formats can include place IDs and matching OpenStreetMap or Overture identifiers so OpenMapX can recognize duplicates when you import the file again. Reimporting an OpenMapX export preserves source credits and keeps addresses separate from notes.

## How saved data is protected

Use HTTPS. The app restricts private lists to your account, but [the operator can read them](./accounts-and-privacy.md#who-can-read-synchronized-data), including notes and labels. Existing backups can retain deleted places until they expire.

## Sharing a list

Open a list, press **Share** and choose the link type. **Live** and **Snapshot** publish the list through a **share link**, a short URL (`https://<your-host>/s/…`) that anyone can open without an account. An **Invitation** shares it with one account.

- **Live**: viewers always see the current list, including later edits.
- **Snapshot**: viewers see the places selected when you created the link. Later list edits do not change the snapshot. Source restrictions still apply.
- **Invitation**: one person with an account on the same instance adds the list to their own. See [Share a list with another account](#share-a-list-with-another-account).

The page behind a share link shows the places on a map and in a list. Choose a place in the list to see it on the map, or tap a point on the map to find it in the list. People with an account can press **Save a copy** to add the places to a new list of their own, which later changes to yours don't reach. Large lists are copied in batches. If a later batch fails, choose **Resume copy** on the same page to add the remaining places to the new list. Leaving the page keeps the places already saved.

Invitations expire after 7 days by default. Live and snapshot links default to **Never**. Before creating a link, you can choose **Never** or an expiry of 1, 7 or 30 days. You can **reset** a link to replace its URL immediately or **delete** it at any time. Revocation is immediate and responses are non-cacheable (`Cache-Control: no-store`).

If the operator restores the database, all links and invitations stop working. People who accepted an invitation lose access too. Check the restored list before sending a new link or invitation. Copies people saved separately stay independent.

Each account can hold 100 share links, including expired links until deleted. Snapshot lists support at most 1,000 places. Live list reads also return at most 1,000 entries, so use smaller lists when sharing a large collection.

Anyone with a live or snapshot URL can read the shared content. The page omits account identity and asks search engines not to index it; that does not prevent recipients from copying or forwarding it. Shared places include their provider identifiers and credits when available. Notes stay private. List names, place names, addresses and locations can still identify you. Review them before creating a link.

The database stores a hash of the bearer token, while the list or snapshot content remains readable to the server. A revoked link cannot retract copies a recipient already saved.

Manage every link you've created under **Account settings → Shared links**.

### Share a list with another account

1. Create an **Invitation** and send the link privately. The first person with an account on this instance who accepts the link and does not already have access gets the list. This includes anyone the link is forwarded to. Create a separate invitation for each person. Expiry closes an unused invitation. Anyone who accepted keeps their access.
2. They open the link, sign in and choose **Add to my lists**. Anyone with the link sees the list's name and your account name.
3. The list appears for them in **Saved → Lists** under **Shared with me**. They see its places and your later edits, but not your notes, and they cannot change it. Source restrictions apply as in a share link.

Press **Share** again to see the **People with access** by their account name. Remove a person to end their access immediately. They can also leave the list themselves with **Remove from my lists** in its overflow (⋮) menu. Deleting the list or either account ends the access too. As with a link, this cannot retract copies they already saved.

Lists shared with you need a connection. **Offline saved places** keeps only your own lists.
