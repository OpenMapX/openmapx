---
impacts: [breaking, operator-action]
---

## What changes

The browser and the installed app now guide trips with the same code, and the phone, web page and native API require mobile protocol 6. From this version on, the server and the app no longer need to be updated together: a release that only adds optional fields or messages, which the other side can do without, keeps the protocol version. The app and the server still need matching versions when the protocol version is raised.

A trip that was under way before this update ends with it. A browser cannot resume it after a reload, and the updated app stops tracking it. Plan it again.

## Who is affected

Operators serving the installed app, and anyone updating or rolling back a phone or server across this change.

## Required action

Make the compatible phone build available first. Ask riders to finish active trips before updating the web page and API together. For a rollback, restore matching versions on both sides.
