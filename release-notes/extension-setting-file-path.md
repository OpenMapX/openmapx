---
impacts: [breaking]
---

## What changes

With the `openmapx` launcher, a relative path for `--set-file` in the `openmapx ext` commands starts in the directory where you run the command, as for other options. Before, it started in the instance directory.

`openmapx integrations install` refuses an empty `--sha256`. Before, it ignored one unless `--artifact` was given, so a script with an unset variable installed the integration without the check.

The messages of failed `openmapx integrations install` and `openmapx integrations remove` commands have new texts, which contain the reason.

## Who is affected

Scripts that use one of these options, or that search the output for the old texts.

## Required action

Run such a script from the instance directory, or give `--set-file` an absolute path there. Give `--sha256` a checksum, or leave the option out.
