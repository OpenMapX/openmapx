---
"@openmapx/extension-contracts": minor
"@openmapx/extension-cli": minor
---

Extension authors can add `"default": "on"` alongside `"optional": true` on a service in `extension.json`. The host selects it at install unless the operator uses `--skip-service` during preview and install. Updates keep the operator's selection.
