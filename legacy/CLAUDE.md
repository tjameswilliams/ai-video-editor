# AI Video Editor (legacy) - project conventions

This is the original Electron app, deprecated in favour of the Rust app at the
repository root. Only fixes go here. Run every command below from `legacy/`.

## Copy & prose styleguide

- **Never use em dashes (—) anywhere.** Not in site copy, UI strings, error
  messages, docs, code comments, or commit messages. Restructure the sentence
  instead: use a comma, colon, period, parentheses, or a plain hyphen for
  ranges. This applies to every file in this repo and all marketing copy.

## Build & release quick reference

- Dev: `bun run dev` (server :3084, client :5176)
- Package: `APPLE_KEYCHAIN_PROFILE=<notary-profile> npm run package:mac`
- Release: `APPLE_KEYCHAIN_PROFILE=<notary-profile> npm run release -- patch`
- Website deploy: `../website/scripts/deploy.sh` (AWS profile `radius`)
- Full guides: docs/DEVELOPMENT.md and docs/RELEASING.md
