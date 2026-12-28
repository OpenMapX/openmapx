---
"@openmapx/extension-contracts": minor
"@openmapx/extension-cli": minor
---

`openmapx-ext validate --kind service` refuses a service without `container.digest`, as every host does when it installs the service. Publish the image and add its `sha256:` digest before validating. The scaffolded service manifests have no digest, so their validation fails until you add one. `@openmapx/extension-contracts/service` exports the shared rule as `serviceImagePinProblem`.
