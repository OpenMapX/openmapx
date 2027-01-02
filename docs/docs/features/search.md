---
title: Find places and addresses
description: Search by name, address, category, code or coordinates and check where your query goes.
---

# Find places and addresses {/* #search--autocomplete */}

Type in the search bar and choose a suggestion to open the [place panel](./places.md). Check the town and street if several results share a name. Pressing Enter can open a clear match or search the area for branches of a chain. If a business and a city share a name and both are close matches, Enter can leave the suggestions open. Check the location and select the result you want.

Matching [saved places](./saved-places.md) already on this device, labels, recent destinations and past searches can appear while the map is still waiting for suggestions. Choose a recent destination to return to its pin. Choose a past search to run it again. These suggestions work with AI search turned off.

As you type, the map asks providers for suggestions and cancels outdated requests when you edit the text. If suggestions do not give a clear match, pressing Enter can request a full address lookup. Without a connection, the search bar looks in your [downloaded areas](./offline-maps.md#search-downloaded-areas).

**No matches found** means that the search answered and has no such place. Check the spelling or add the town. If suggestions could not be loaded, or some sources did not answer, choose **Retry**. The place can still exist.

## What you can search for

| Try                                  | What to expect                                                                                 |
| ------------------------------------ | ---------------------------------------------------------------------------------------------- |
| A business, street or address        | Suggestions near the map and matching places farther away. Add the town to narrow the results. |
| `pharmacy` or `pharmacy near me`     | Places in the visible area. Pan the map and choose **Search this area** to look elsewhere.     |
| `pharmacy in Cologne`                | Places of that kind in a town, or near a station, landmark or address.                         |
| `52.5163, 13.3777` or a Plus Code    | A pin. Without N, S, E or W, enter latitude first, then longitude.                             |
| `N 52° 30.976 E 013° 22.662`         | A pin. Degrees, minutes and seconds work too, as copied from Wikipedia or a GPS device.        |
| A link from another map              | The place in a Google Maps, Apple Maps, OpenStreetMap or `geo:` link.                          |
| A station, stop code or airport code | Matches from available transit and airport sources. Check the full name as codes can overlap.  |
| **Home**, **Work** or a custom label | Your [labeled places](./saved-places.md) when signed in.                                       |

You can type a complete category name such as `farmacia`, `apteka`, `φαρμακείο`, `supermercato` or `カフェ`. Choose the category in your interface language to search the visible area. To find a stop on a planned route, use [Stops along the route](./directions.md#find-stops-before-you-start).

Shortened links such as `maps.app.goo.gl` do not say where they lead, and OpenMapX does not open them to find out. Open the link first and copy the full address, or paste the coordinates. With the installed web app on Android you can also share a place from another app to OpenMapX. If the link is shortened, OpenMapX searches for the name shared with it.

To search somewhere else, type a kind of place and a town, district, station or landmark, in either order: `pharmacy Cologne`, `Köln Apotheke` or `restaurants near Alexanderplatz`. English and German words work in both languages. Choose the first suggestion or press Enter, and the map moves there and searches the visible area. If a business has exactly the name you typed, such as Hotel Berlin, it stays first. The suggestion only appears if the place is found, and states or countries are too large for it. This works with AI search turned off.

<span id="keeping-distinct-places-in-the-list" />In category results, **Open now** hides places known to be closed. If the hours are unconfirmed, check with the place before you go. Missing addresses or category tags can leave places out. For more results, try a simpler term, move the map closer or remove a filter. A chain may have several nearby branches, and a station and its entrance can appear separately.

Many places have no name in OpenStreetMap, for example post boxes, benches or table tennis tables. Search for the kind of place, such as `Briefkasten`, and choose it from the suggestions. Results without a name are listed by what they are or by who runs them, such as the bank of an ATM.

## Search in a sentence {/* #natural-language-search */}

Try “vegan cafes with wifi open now” or “Italian restaurants near the Louvre” and press Enter. Choose the sentence suggestion above the ordinary results if it appears. OpenMapX looks for categories, hours, location and supported attributes. Words like “quiet” may have no matching filter, and the results say so. Check the actual results and times.

An instance without an AI model reads English and German sentences with a fixed vocabulary: a kind of place, a cuisine, opening times, a place to search near and attributes such as wheelchair access, outdoor seating or vegan food. If it does not know a word, it searches for the text as a name instead. The **AI** badge appears only when a model read the sentence.

In a sentence, “near me” can use the current map view. If the named area cannot be found, check the map before assuming the results are nearby. You can turn off AI search in **Settings**.

### Privacy and consent

By default, the server uses a local Ollama model if available, then a keyword parser. A local model can run on a separate private server and receive your full search and map coordinates with up to five decimal places. Check the privacy page for your instance.

If your instance also offers cloud AI, the app asks before sending your full search text and the rounded coordinates of the map center to the listed providers. The server rounds each coordinate to at most two decimal places. Search text stays as entered, so an address or a name can still identify you. Avoid sensitive details.

Choose **No thanks** to keep using search without cloud AI. To change your choice, open **Settings → Search → Cloud AI search** on the map. Turning it off stops future cloud requests. This browser remembers the choice for the current account or signed-out visitor and the listed providers. A different account, provider list or cloud policy requires a new choice.

The default cloud policy requires you to sign in first. An open policy also lets signed-out visitors opt in. With a strict policy or without a configured cloud provider, cloud AI is unavailable.

<span id="provider-architecture" />Even a locally parsed query can go to a hosted [geocoder](../guides/geocoders.md) or [place source](../guides/osm-data-queries.md) for results. Your browser reads coordinates, Plus Codes and map links itself and does not contact the linked site. Opening the pin can request an address and photos from the server, and a link to an OpenStreetMap object is looked up there by its ID. See the instance's privacy page or the [parser and consent reference](../developer/natural-language-search.md#provider-architecture).

## Voice search

Choose the microphone, grant permission and speak your query. Tap again to finish. The search runs when the transcript is final. To cancel dictation, edit or clear the text before it finishes.

On the web, your browser may send audio to its speech service. Type instead if the button is missing or you prefer to keep audio on your device.

The native app uses on-device recognition on supported iOS and Android 13 or later devices. The transcript follows the same search and history rules as typed text. Leaving the page or putting the app in the background cancels listening.

If permission was denied, check the microphone setting and, on iOS, speech recognition. Android may need to download the language model while online. On iOS, check the keyboard language and Dictation.

## Clear recent searches

Search history is off by default. Turn on **Settings → Search → Search history** to keep up to 10 search terms and 20 destinations with their coordinates on this device. Recent destinations can also appear on a connected car display.

Focus the empty search box and choose **Recent searches → Clear history** to remove both lists. Turning off **Search history** clears them and stops recording new entries. If you also enabled [recent map data](./offline-maps.md#recent-map-data), clear that cache separately.

## When names fail but coordinates work

After typing at least three characters, check any address coverage shown above the suggestions. A local index can return a nearby business with the same name as a distant city. If **Search online once with overpass.ch** appears, choosing it sends your current text and language to that service for a separate search. Editing the text clears those results.

Finding new places by name needs a configured provider. A map that displays streets can still lack address search. If every name fails, tell the operator which area and query you tried. Operators can [check credentials and provider order](../guides/geocoders.md).
