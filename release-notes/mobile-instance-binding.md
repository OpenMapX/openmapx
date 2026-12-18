---
impacts: [migration]
---

## What changes

The phone app asks before ending guidance to switch servers. Each server can access only its own trip, alerts and stop acknowledgements. Background navigation and Android Auto follow the trip’s server. Provider and passkey sign-in require the build’s default server.

## Who is affected

People using the installed iOS or Android app with multiple servers.

## Required action

The local database upgrades automatically. If several servers are already saved, the app discards old stop acknowledgements and cached stop replies whose server cannot be determined. On added servers, sign in with email, password and TOTP in the web view.
