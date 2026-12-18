# Releasing

The maintainer's guide to packaging, signing, and shipping AI Video Editor.
Anyone can run the unsigned steps to produce a personal build; the signing,
notarization, and distribution steps require the maintainer's credentials,
which live in the macOS keychain and AWS SSM and are never committed.

## One-time setup (maintainer)

1. **Apple Developer ID Application certificate** in the login keychain.
2. **Notarization credentials** stored once via:
   ```bash
   xcrun notarytool store-credentials <profile-name> \
     --apple-id <apple-id-email> --team-id <team-id>
   ```
3. **AWS CLI profile** with access to the website stack's account (the
   scripts use the profile name `radius`; override with
   `AWS_PROFILE_OVERRIDE`).
4. **Stripe secrets in SSM** (names only; values are set out of band):
   `/ave/stripe/secret-key` and `/ave/stripe/webhook-secret`, both
   SecureString, in us-east-1.

## Package a macOS build

```bash
APPLE_KEYCHAIN_PROFILE=<profile-name> npm run package:mac
```

Maintainer shortcut: `npm run package:mac:notarized` runs the same pipeline
with the default keychain profile (`ave-notary`) baked in, for producing a
signed, notarized, shareable DMG locally without the release ceremony. Set
`APPLE_KEYCHAIN_PROFILE` to override the profile.

`scripts/package-mac.sh` runs the whole pipeline:

1. Builds the client and bundles the server into the Electron main process.
2. Assembles `build/pack-staging/` with a flat, production-only npm install
   (the repo's Bun-managed `node_modules` is never packaged directly).
3. Rebuilds `better-sqlite3` against Electron's ABI.
4. Runs electron-builder with asar disabled (the runtime rspack/esbuild
   binaries cannot read asar archives), bundling FFmpeg, ffprobe, and
   Remotion's Chrome Headless Shell as resources.
5. Signs with the Developer ID, notarizes, and staples both the app and the
   DMG container.

Output: `build/pack-staging/release/AI Video Editor Legacy-<version>-arm64.dmg`.
Without notarization credentials the script still produces a signed (or
ad-hoc) DMG for local testing and says so.

Verify any build:

```bash
xcrun stapler validate "build/pack-staging/release/"*.dmg
spctl -a -t open --context context:primary-signature -v "build/pack-staging/release/"*.dmg
```

## Cut a release

```bash
APPLE_KEYCHAIN_PROFILE=<profile-name> npm run release -- patch   # or minor / major / x.y.z
```

`scripts/release.sh` refuses to run from a dirty tree or without
notarization credentials, then: bumps the version, packages, verifies
Gatekeeper acceptance, writes a SHA256 checksum, commits and tags, pushes,
and creates a GitHub Release with the DMG attached.

## Ship to the store

Buyers download through the website's purchase flow, not GitHub. After a
release, upload the DMG to the private fulfillment bucket (the sales Lambda
serves it via short-lived presigned URLs after Stripe verifies payment):

```bash
aws s3 cp "build/pack-staging/release/AI Video Editor Legacy-<version>-arm64.dmg" \
  "s3://<fulfillment-bucket>/releases/AIVideoEditor-Legacy.dmg" \
  --content-type application/x-apple-diskimage --profile radius --region us-east-1
```

The bucket name comes from `../website/infra/outputs.json`
(`FulfillmentBucketName`).

Prefer `../website/scripts/deploy.sh` over a manual `aws s3 cp`. Since the
Rust app took over the main download and the update feed, this app is a
second download for buyers, uploaded with `AVE_LEGACY_DMG=<path>`. It is never
announced in the feed, and `deploy.sh` refuses to announce a version older
than the published one, so it cannot be shipped through `AVE_DMG` by mistake.

## Update notifications

The packaged app checks `GET /api/update-check` once per launch, which
fetches `https://getaivideoeditor.com/latest.json` and compares against the
running version. When a newer version is published, the top bar shows an
"Update available" pill linking to the site's download page (existing buyers
re-download through their receipt link).

Once the Rust app ships, the feed announces it. It is a separate app with a
library of its own, so in 0.1.3 and later, for versions from 0.2.0 on, the pill says "New app available"
and its tooltip explains that it installs next to this one and does not open
these projects. There is no feed for releases of this app any more:
`deploy.sh` only announces the Rust app.

From 0.1.3 this app is called "AI Video Editor Legacy", so it no longer has
the file name of the Rust app and both can be in Applications. It keeps its
appId and its data folder (`Application Support/AI Video Editor`), so updating
from 0.1.2 loses nothing. 0.1.2 can be deleted afterwards, or is replaced when
the Rust app is dragged into Applications.

## Website

See [website/README.md](../../website/README.md) for the site and sales-stack
architecture. Deploying site changes:

```bash
../website/scripts/deploy.sh          # build, CDK deploy, S3 sync, invalidation
AVE_DMG=skip ../website/scripts/deploy.sh   # skip re-uploading the DMG
```

The hero and feature-card animations are Remotion compositions in
`website/demo/`; re-render after changes with:

```bash
node website/demo/render.mjs                       # everything
node website/demo/render.mjs captions models       # a subset
```

## Linux

`.github/workflows/package.yml` builds a Linux AppImage on CI (packaging
must run natively per platform so the staged npm install selects the right
native binaries). Trigger via workflow dispatch or a version tag. Windows
packaging is not wired up yet.
