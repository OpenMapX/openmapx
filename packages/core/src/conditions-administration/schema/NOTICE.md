# OpenConditions administration contract

`admin.openapi.json` is an unmodified copy of OpenConditions' administration API document:

- Source: <https://github.com/OpenConditions/openconditions>, `services/ingest/admin-openapi.json` at commit `1ef47832562fd4b934c3d363a8421d150d2c83b4`
- API path: `/admin/v1`
- SHA-256: `686e2157c8fa75b60dc9086da2c473b3806515e81896d470bfa41ecf3b26ccfc`
- License: AGPL-3.0-or-later, as the OpenConditions service that generates it

`scripts/conditions-administration/contract.mjs` prepares the document for the client generator. It removes the instance header, which the transport adds to every request, and gives each request a second shape without the actor for the host's own route. It changes no field. It stops when the document has other operations, or when a request accepts unknown fields.

Answers are read openly and requests strictly. An answer may gain fields, and a list of values in it, such as the reasons a feed is held, may gain values. The page has a general text for a value it does not know. Two lists stay closed, because they say what became of a decision: `Decision.outcome` and `Attempt.state`. An answer with another value there is not read, and the page says that the outcome is unknown.

The client checks every rule of the document before it sends a request. The generator leaves out the patterns for names in an open object, so `codegen.mjs` adds them from the document. A rule that neither would check stops the generation.

Answers may gain fields under `/admin/v1`, and the client drops the ones it does not know. A breaking change gets another path.

To refresh the copy, review the difference in OpenConditions and take the file byte for byte from the commit. Replace `COMMIT` with its full hash and run the commands from the OpenMapX repository with an OpenConditions checkout beside it.

```bash
schema=packages/core/src/conditions-administration/schema
git -C ../openconditions show COMMIT:services/ingest/admin-openapi.json > "$schema/admin.openapi.json"
shasum -a 256 "$schema/admin.openapi.json"
```

Write the commit and the SHA-256 into the list above. They stand nowhere else. Then run `pnpm conditions-administration:generate`, `pnpm openapi:generate` and `pnpm sdk:generate`, since the host's own API document and SDK carry these shapes.
