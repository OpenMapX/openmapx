---
"@openmapx/extension-contracts": minor
---

`@openmapx/extension-contracts/archive` exports `checkIntegrationMessages` and
`MESSAGE_FILE_MAX_DEPTH`. The function checks a parsed `messages/<locale>.json`
file the way the web app reads it: a JSON object whose values are strings or
nested objects, at most 8 levels deep, with no dot in a key and none of the keys
`__proto__`, `constructor` or `prototype`. It returns
`{ ok: true, messages }` or `{ ok: false, reason }`; the file's size limit
(`INTEGRATION_ARCHIVE_LIMITS.messageBytes`) is still the caller's check. The
manifest and archive schemas are unchanged. `openmapx-ext package` and
`validate` and every install path apply the check to each message file.
