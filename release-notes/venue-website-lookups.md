---
impacts: [operator-action]
---

## What changes

Menu, ordering and booking links that a restaurant or hotel offers on its own website appear again. The server reads the website named in the map data as a source of its own, **The place's own website** (`venue-website`). It was blocked before, so these links only appeared when the map data contained them.

## Who is affected

Installations that use the Restaurants or Hotels integration.

## Required action

To show these links, turn on **Read restaurant websites** in **Admin → Integrations → Restaurants** and **Look up booking links online** in **Hotels**. Until then the server contacts no such website and the places keep the links from the map data. The recommended set in setup includes both.
