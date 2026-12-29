---
title: Write and check documentation
description: Choose where a change belongs, edit a guide and verify links, examples and the rendered site.
---

# Write and check documentation

Start with the task that changed. Find it from the [homepage](../overview/introduction.md) or search for the control, command or error. Update the existing answer and link to it from related tasks. Add a page only when the reader has a different goal or needs a separate reference.

For example, the [address search guide](../guides/geocoders.md#choosing-between-photon-and-tachyon) compares Photon and Tachyon in one place. Readers can choose an engine, set it up and check where a search goes if it fails. When that behavior changes, correct the guide and remove outdated examples elsewhere in the same PR.

## Choose a home

| Reader's goal                                        | Source                                                                                                      |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Decide whether to use OpenMapX                       | Root README and `overview/`                                                                                 |
| Use a control or interpret a result                  | `features/`                                                                                                 |
| Install the first map or look up a setting           | `install/`                                                                                                  |
| Choose and test a provider                           | `guides/`                                                                                                   |
| Maintain or recover an instance                      | `administration/`                                                                                           |
| Use an API, build an extension or change the project | `developer/`                                                                                                |
| Check a version-specific change                      | [Release fragments](https://github.com/OpenMapX/openmapx/blob/main/release-notes/README.md) and `releases/` |

Keep contributor policy in [CONTRIBUTING.md](https://github.com/OpenMapX/openmapx/blob/main/CONTRIBUTING.md). Put fixture instructions and test or measurement records beside the owning tool. Keep package-specific usage in the shipped README. Link to the [OpenAPI document](./using-the-api.md) for wire formats.

### Integration directory

The [directory](../guides/integration-directory.mdx) reads a snapshot because the documentation image builds from `docs/` alone. Edit `integrations/<id>/manifest.json` and the matching `strings/en.json` source disclosures. Update the other locales with the product change. Run `pnpm -C docs directory` from the repository root and review the generated `docs/src/integrations.json` diff. CI repeats the comparison with `--check`.

Write a guide for decisions the directory cannot make, such as when a fallback sends a query off-site. Include prerequisites, a representative request, what success looks like and the most useful failure check. Avoid copying provider pricing or the entire schema.

## Write for the next action

Use the visible control names and sentence-case headings. Keep each paragraph on one line in Markdown. Use a new sentence, a comma or parentheses instead of an em or en dash. Write ranges with “to”. Name missing values in tables. Never separate links or facts with a middle dot. See the [writing rules for contributors](https://github.com/OpenMapX/openmapx/blob/main/CONTRIBUTING.md#code-style) for exceptions. Describe what readers can do now. Cut promotional claims, repeated summaries and implementation history. Include a date or version only when it changes what the reader should do.

State the required access, platform and working directory before a command. Give a complete example and explain placeholders. Put the expected result and recovery step beside the command. Warn before a step loses data or sends it elsewhere. Distinguish an optional integration from a default, and an accepted job from a finished one.

Before adding a paragraph, follow the task from its first step to a visible result. Replace the old instructions where the decision happens. Keep prerequisites and warnings before the action, especially for permissions, charges and data loss. Move alternatives and uncommon failures out of the main sequence.

For example, the [first installation](../install/getting-started.md) gives one set of answers for reaching a map. The [configuration reference](../install/configuration.md#initial-provider-choices) explains the alternatives. Use a short disclosure for an optional example within a step. Give a separate task, such as [replacing a lost host](../administration/rebuild-instance.md), a direct link that someone can find during an outage.

## Keep links working

Use relative Markdown links. Give each article a short `title` and `description`. Order it in `docs/sidebars.ts` without changing the URL just to move it in the menu. If you merge pages, update incoming links in the repository and register the former path in `docs/scripts/redirects.mjs`. Preserve a linked heading with an explicit ID.

```markdown
## Choose a geocoder {/* #provider-configuration */}
```

Include useful alternative text for images. Use Mermaid for relationships that are hard to describe in prose. Provide `accTitle` and `accDescr` and put wide diagrams in a focusable, labeled `docs-diagram` region. See [the request path](../overview/how-it-works.md#a-deployment-at-a-glance).

## Verify a change

From the repository root, install both locked workspaces, format the changed Markdown and check the production site. Substitute your own file in the formatting command.

```bash
pnpm install --frozen-lockfile
pnpm -C docs install --frozen-lockfile
pnpm exec prettier --check docs/docs/developer/documentation.md
pnpm -C docs directory --check
pnpm -C docs typecheck
pnpm -C docs build
pnpm -C docs check:site
pnpm -C docs serve --host 127.0.0.1 --port 3005 --no-open
```

Open `http://127.0.0.1:3005`. Test navigation from a fresh page, keyboard search and incoming links. Check narrow screens, both themes, tables and code. The build rejects broken internal links and anchors. `check:site` checks the local build against the current content and incoming help links. [Check the public site](https://github.com/OpenMapX/openmapx/blob/main/docs/README.md#verify-the-published-site) separately after deployment. Test examples against the owning code or a disposable environment. Report which commands, devices or recovery steps you could only review statically. Follow the [quality bar](https://github.com/OpenMapX/openmapx/blob/main/CONTRIBUTING.md#quality-bar) before pushing.
