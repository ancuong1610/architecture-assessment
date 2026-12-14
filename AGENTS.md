# Notes for coding agents

- **Before you change code:** read `docs/README.md` for the layout, and the newest spec in `docs/superpowers/specs/`
  for the feature you touch.
- **Tests:** write a failing test first, then run `npm test` and `npm run check`. Both must pass before a commit.
- **Copy rule:** user-facing text is plain English, one idea per sentence, and says what the user gets.
- **Licences:** never copy proprietary CodeBoarding code. MIT and Apache-2.0 sources may be used with attribution in
  `THIRD_PARTY_NOTICES.md`.
- **Releases:** bump `package.json`, add a `CHANGELOG.md` entry, and build with `npm run package`. Pushing, tagging and
  publishing need the owner's OK.
