# Repository rules

## Versioning

- Treat `version.json` as the sole source of truth for the app version.
- Never hand-edit the version, version code, Xcode version settings, or release tag.
- Bump only through `npm run version:bump -- <patch|minor|major> --reason "..."`.
- Follow `VERSIONING.md`; one release may only advance one semantic-version level.
- Run `npm run version:check` before committing a release.
- Never reuse, move, or delete a published `vX.Y.Z` tag.
