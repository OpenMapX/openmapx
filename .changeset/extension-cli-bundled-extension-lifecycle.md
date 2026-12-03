---
"@openmapx/extension-cli": patch
---

Refresh the extension CLI's bundled core inputs after shared core modules gained
the handling of installed extensions a release cannot run: the record loader sets
such a community repository aside, the service registry reports its services as
retired, the release manifest's extension protocols are read, and the operations
contract and the extension administration contracts gained the fields and
operations for enabling, disabling and removing an extension's data. The
extension scaffolding, validation and packaging command interfaces remain
unchanged.
