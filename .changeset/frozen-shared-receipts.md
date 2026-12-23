---
"@openmapx/extension-contracts": minor
"@openmapx/extension-cli": patch
---

`parseContributors` returns frozen receipts and hands a receipt it already validated on as is, so records can share one instead of copying it. Code that assigned to a returned receipt must spread it into a new one: `{ ...receipt, attributionText }`. The returned array can still be changed. Rebuild the extension CLI against these contracts.
