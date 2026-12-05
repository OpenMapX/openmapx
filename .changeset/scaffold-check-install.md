---
"@openmapx/extension-cli": minor
---

Add a `check-install` script to the provider, engine and overlay scaffolds and run it in their generated workflow after packaging, so a project's CI refuses an archive the host installer would refuse. Existing projects can add `"check-install": "openmapx-ext check-install ../<id>.tar.gz"` and the matching workflow step.
