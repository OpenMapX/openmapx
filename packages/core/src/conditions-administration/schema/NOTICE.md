# OpenConditions administration contract

`admin.openapi.json` is an unmodified copy of OpenConditions' administration API document:

- Source: <https://github.com/OpenConditions/openconditions>, `services/ingest/admin-openapi.json` at commit `60833e244c574fc73f0f7d402c73774da753571f`
- API path: `/admin/v1`
- SHA-256: `bea2313d04355c4ce392b1e24f816d9f0597272f9f174831070900e468649a2e`
- License: AGPL-3.0-or-later, as the OpenConditions service that generates it

`scripts/conditions-administration/contract.mjs` prepares the document for the client generator. It removes the instance header, which the transport adds to every request, and gives each request a second shape without the actor for the host's own route. Answers are opened, since they may gain fields, and so is every list of codes in an answer that stands beside the service's own `message` or `what`: a new code is then shown with that text instead of refusing the whole answer. It changes no field. It stops when the document has other operations, or when a request accepts unknown fields.

The client checks every rule of the document before it sends a request. The generator leaves out the patterns for names in an open object, so `codegen.mjs` adds them from the document. A rule that neither would check stops the generation.

Answers may gain fields under `/admin/v1`, and the client drops the ones it does not know. A breaking change gets another path.

To refresh the copy, review the difference in OpenConditions, copy the file byte for byte, update the commit and hash here and the hash in `scripts/conditions-administration/codegen.mjs`, then run `pnpm conditions-administration:generate`. Regenerate the API document and SDK that carry these shapes with `pnpm openapi:generate` and `pnpm sdk:generate`.
