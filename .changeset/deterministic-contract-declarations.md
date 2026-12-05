---
"@openmapx/extension-contracts": patch
---

Build the same declaration files every time from the same source, so the packed
archive's checksum is reproducible and can be pinned. Members of literal unions
and the keys of inferred enum objects in the `.d.ts` files now appear in a
stable order, which differs from the order earlier builds happened to print.
The types themselves are unchanged.
