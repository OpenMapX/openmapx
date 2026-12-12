---
impacts: [migration]
---

## What changes

The initial database schema stores translation keys and parameters alongside English operations titles. The administration pages show busy lease holders, services left stopped after rollback, translated extension review warnings and score details, and variable names added or removed since the configuration a revert restores.

## Who is affected

Administrators reviewing service health, backups, extensions and updates, and developers using an unreleased database baseline. Keyboard users can move between map results and place details without returning to the search field.

## Required action

New installations need no extra steps. Developers using an earlier unreleased baseline must recreate their development database before applying this baseline. Review the current environment before reverting an update. The comparison lists names only and does not restore values.
