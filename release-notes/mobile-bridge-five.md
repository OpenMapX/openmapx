---
impacts: [breaking, operator-action]
---

## What changes

The phone, web page and native API require bridge protocol 5. The phone lists downloaded areas even when it cannot read their metadata. The offline map package format stays at version 2.

## Who is affected

Operators serving the installed app and anyone updating or rolling back a phone or server need matching builds.

## Required action

Make the compatible phone build available first. Ask riders to finish active trips before updating the web page and API together. For a rollback, restore matching versions on both sides. If a download cannot open, update the app, return to the same server and choose **Check again** in **Offline maps**. Confirming removal permanently deletes that local download.
