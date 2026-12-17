---
"@openmapx/extension-cli": patch
---

The extension CLI’s bundled file reader now reports a file change when another process replaces a file immediately after it opens. It still refuses to read files with extra hardlinks or unsafe permissions.
