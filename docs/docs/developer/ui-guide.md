---
title: Build consistent UI
description: The text sizes, corner shapes, colours and shared parts to use in the web app, in built-in integrations and in extensions.
---

# Build consistent UI

Use this page when you add or change a screen, a legend or a map popup. Start with a shared part, then with the theme's defaults, and write your own styles last. To see every part in both colour schemes, start the web app with `pnpm dev` and open `/dev/ui`. The page exists only in development.

The values live in [`packages/core/src/theme.ts`](https://github.com/OpenMapX/openmapx/blob/main/packages/core/src/theme.ts) and become component defaults in [`apps/web/src/lib/appTheme.ts`](https://github.com/OpenMapX/openmapx/blob/main/apps/web/src/lib/appTheme.ts). Admin uses the same theme with denser tables and controls.

## Text

| Use                                | `variant`            | Size  |
| ---------------------------------- | -------------------- | ----- |
| Page title                         | `h5`                 | 24 px |
| Panel or dialog title              | `h6`                 | 22 px |
| Section heading, first line of row | `subtitle1`, `body1` | 16 px |
| Default text and every control     | `body2`, `subtitle2` | 14 px |
| Secondary detail                   | `caption`            | 12 px |
| Scale ticks                        | `overline`           | 11 px |

Set the size with `variant` on `Typography`, or with `typography: "caption"` in `sx`. Buttons, chips and tabs already have the right size. Turn-by-turn guidance may use larger figures, because people read it at a glance. Write labels in sentence case.

An icon is 24 px in a header, 20 px in a button or row (`fontSize="small"`) and 16 px beside text (`fontSize="inline"`).

## Several facts together

Write facts the way you would say them. For example, write “You’re offline. Showing cached data.” Never use a middle dot or bullet to join facts. Keep punctuation that belongs inside a word. Use bullets for lists. The interface can use compact numeric ranges and a single missing-value marker. In documentation, spell out ranges with “to” and name missing values.

| The facts                              | Write                                      | Example                          |
| -------------------------------------- | ------------------------------------------ | -------------------------------- |
| Read as one phrase                     | A comma                                    | 1 transfer, 650 m walk           |
| One explains the other                 | Brackets                                   | 25 min (18 km)                   |
| A label and its value                  | A colon                                    | Aachen → Monschau: 25 min        |
| Already differ in colour or weight     | A wider gap, for example `ml: 0.75`        | **Open**&ensp; Closes at 18:00   |
| Have nothing to do with each other     | A line for each                            | Trip times, then the time driven |
| Credits of different sources in a line | A vertical bar, as in `AttributionNotices` | © OpenStreetMap \| Photon        |

## Shapes

Import `RADIUS` from `@/integration-api/runtime/theme`, or from `@openmapx/web-sdk` in an extension.

| Shape            | Use                                                   | Size  |
| ---------------- | ----------------------------------------------------- | ----- |
| `RADIUS.small`   | Swatches, line badges                                 | 4 px  |
| `RADIUS.field`   | Inputs, tiles, photos                                 | 8 px  |
| `RADIUS.card`    | Cards in a panel, popups, menus, notices, map buttons | 12 px |
| `RADIUS.surface` | Dialogs, sheets, legends and other floating surfaces  | 16 px |
| `RADIUS.full`    | Buttons, chips, search, progress bars                 | Pill  |

## Colours

Use palette names, such as `text.secondary`, `error.main` or `divider`. They have a light and a dark value, and a test checks that each pair is readable.

- Details take `text.secondary`. `text.disabled` is too faint to read: use it only for controls that are off and for decoration.
- Text on a filled colour takes its `contrastText`. The brand green is light in dark mode, so white on it is unreadable.
- A quiet background takes a `soft` colour with its `onSoft` text, for example `warning.soft` with `warning.onSoft`.
- How bad something is takes `severity.minor`, `moderate`, `major` or `critical`, each with `text` and `soft`.
- Colours that carry data, such as a depth scale or a line's colour, go in a named constant and into a swatch. Never use them for text.

On top of a photo or a dark scrim, use `OVER_PHOTO` from `@/integration-api/runtime/theme`. Its colours are the same in both schemes.

Colour is never the only signal. Add a word or a symbol.

In plain CSS and popup HTML, use the variables in `apps/web/src/app/globals.css`, such as `--omx-overlay-text` and `--omx-radius-card`.

## Shared parts

| You need                                      | Use                                                                         |
| --------------------------------------------- | --------------------------------------------------------------------------- |
| A map popup                                   | `buildPopup`, or `PopupCard` when React renders the popup                   |
| Controls and keys in a legend                 | `LegendSwitch`, `LegendChoice`, `LegendFilters`, `LegendScale`, `LegendKey` |
| Why a layer shows nothing                     | `LegendStatus`                                                              |
| Something that is on or off                   | `FilterChip`, or `SwitchRow` in settings                                    |
| Loading, failed, empty and outdated data      | `QueryState` with `EmptyState`                                              |
| A question before something cannot be undone  | `ConfirmDialog`                                                             |
| The title and Close button of a larger dialog | `DialogHeader`                                                              |
| A page away from the map                      | `PageFrame`                                                                 |

Extensions import the popup, legend and chip parts from `@openmapx/web-sdk`. See [Build an external extension](./building-an-external-extension.md).

## Behaviour

- Say that something is empty only after a successful answer. A failed request shows what failed and a way to try again.
- Apply a switch or a choice at once. Give a form with several fields a Save button. Do not mix both in one form.
- Name the item in a confirmation. Put Cancel first and the action, as a verb, last.
- Everything that reacts to a tap works with the keyboard and shows the focus ring. Hidden controls leave the tab order.
- Use `transitionFor` for a change people see. The app switches changes off for people who prefer less motion. Stop an endless animation yourself.

## What lint checks

`pnpm lint` rejects typed text sizes, numeric corner radii, literal colours in component styles, a colour variable with digits glued to it and a dot between facts. When a case is a real exception, such as a brand's own colour, add a `biome-ignore` comment that says why.
