# Repository rules

## Versioning

- Treat `version.json` as the sole source of truth for the app version.
- Enforce strict SemVer 2.0.0 core versions as `MAJOR.MINOR.PATCH` and tags as `vMAJOR.MINOR.PATCH`.
- Never hand-edit the version, version code, Xcode version settings, or release tag.
- Bump only through `npm run version:bump -- <patch|minor|major> --reason "..."`.
- Follow `VERSIONING.md`; one release may only advance one semantic-version level, with lower components reset to zero.
- Run `npm run version:check` before committing and create tags only through `npm run version:tag`.
- Never reuse, move, or delete a published `vX.Y.Z` tag.
