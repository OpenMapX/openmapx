---
"@openmapx/extension-cli": patch
---

Refresh the extension CLI's bundled core, which now parses credit HTML through a replaceable parser, evaluates each opening schedule once per place context and finds time zones without loading their boundaries up front. The extension scaffolding, validation and packaging command interfaces remain unchanged.
