---
impacts: [breaking, operator-action]
---

## What changes

The API, Data Manager, the `openmapx` command and the integrations refuse a database password file or a Data Manager token file that contains a line break or another control character inside the value. The message is `… file must hold the secret alone`. One line break at the end is still accepted.

The error messages of the `openmapx data` commands have new texts, which contain the reason. They print the ID of a single job when it starts. The exit codes stay the same.

## Who is affected

Installations whose secret files were written or edited by hand. The files that OpenMapX writes hold a single line. Scripts are affected if they search the output of `openmapx data` for the old texts.

## Required action

Before upgrading, make sure that each file named by `DATABASE_PASSWORD_FILE` or `DATA_MANAGER_TOKEN_FILE` holds only the secret on one line. A database password that itself contains a control character has to be changed. Let scripts go by the exit code instead of the text.
