# OpenConditions administration contract

`admin.openapi.json` is an unmodified copy of OpenConditions' administration API document:

- Source: <https://github.com/OpenConditions/openconditions>, `services/ingest/admin-openapi.json` at commit `839c11da83054d54f2931e5bcc32e0c3e6be4d11`
- API path: `/admin/v1`
- SHA-256: `5a0c014d213abdada9c12852f41b2403a38bc0e69d4e891beca198e25940a36b`
- License: AGPL-3.0-or-later, as the OpenConditions service that generates it

`scripts/conditions-administration/contract.mjs` names the shapes the document repeats inline and removes the instance header, which the transport adds to every request. It changes no field. It stops when the document has other operations, or when a request accepts unknown fields.

Answers may gain fields under `/admin/v1`, and the client drops the ones it does not know. A breaking change gets another path.

To refresh the copy, review the difference in OpenConditions, copy the file byte for byte, update the commit and hash here and the hash in `scripts/conditions-administration/codegen.mjs`, then run `pnpm conditions-administration:generate`. Regenerate the API document and SDK that carry these shapes with `pnpm openapi:generate` and `pnpm sdk:generate`.
