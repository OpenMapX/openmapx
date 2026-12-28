---
impacts: [breaking]
---

## What changes

`openmapx services enable` refuses a service that is not installed. It then exits with an error and saves none of the services named in the same command. Before, it saved the name, and every later command that reads the selection failed until the service was installed.

## Who is affected

Scripts that enable the service of an extension before they install the extension.

## Required action

Install the extension first and enable its services afterwards. `openmapx services disable` still accepts any name, so a wrong name that was saved earlier can be removed with it.
