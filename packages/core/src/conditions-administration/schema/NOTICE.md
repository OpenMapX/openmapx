# OpenConditions administration contract

`admin.openapi.json` is an unmodified copy of OpenConditions' administration API document:

- Source: <https://github.com/OpenConditions/openconditions>, `services/ingest/admin-openapi.json` at commit `ca2dc1ff088877d6cd693298f425c344a9bcd946`
- API path: `/admin/v1`
- SHA-256: `f4045377c2ab39201c3ae7603eef8dca449261d0643ff2776b92da7b1dd59130`
- License: AGPL-3.0-or-later, as the OpenConditions service that generates it

`scripts/conditions-administration/contract.mjs` names the shapes the document repeats inline and removes the instance header, which the transport adds to every request. It also opens every list of codes in an answer that stands beside the service's own `message` or `what`: a new code is then shown with that text instead of refusing the whole answer. It changes no field. It stops when the document has other operations, or when a request accepts unknown fields.

Answers may gain fields under `/admin/v1`, and the client drops the ones it does not know. A breaking change gets another path.

To refresh the copy, review the difference in OpenConditions, copy the file byte for byte, update the commit and hash here and the hash in `scripts/conditions-administration/codegen.mjs`, then run `pnpm conditions-administration:generate`. Regenerate the API document and SDK that carry these shapes with `pnpm openapi:generate` and `pnpm sdk:generate`.
