# Releasing

## What is needed once

- Xcode, the latest stable Rust, `ninja` and Python 3.
- The certificate "Developer ID Application" in the login keychain. Without it
  the app is only signed for this Mac.
- For notarizing, credentials stored under a name:
  `xcrun notarytool store-credentials ave-notary`. It is the same profile that
  the app in `legacy/` uses.

## Making the app

1. Raise `version` in `Cargo.toml` and tag the release `v<version>` (the app in
   `legacy/` uses `legacy-v<version>`). It has to be higher than what
   <https://getaivideoeditor.com/latest.json> announces.
2. To try it on this Mac:

   ```bash
   packaging/package-mac.sh
   ```

   With `--app` it only makes the app, in `target/app`, which takes about a
   minute. Mac Command Center uses that.

   To give it to others, with Apple's check:

   ```bash
   APPLE_KEYCHAIN_PROFILE=ave-notary packaging/package-mac.sh
   ```

Everything ends up in `target/package`: the app, the disk image, its checksum
and the source of FFmpeg. The first time also downloads and builds FFmpeg, which
takes about two minutes.

## Testing what is shipped

The packaged app has another FFmpeg than `cargo test` uses. After a change to
`packaging/versions.sh` or to `ave-media`, run the tests with that one:

```bash
FFMPEG_DIR=$PWD/target/ffmpeg/9.1 \
  RUSTFLAGS="-C link-arg=-Wl,-rpath,$PWD/target/ffmpeg/9.1/lib" \
  cargo test --workspace --features ave-connect/pretend --target-dir target/shipped
```

## Publishing

The website, the store and the announcement of new versions are in `website/`.
`website/scripts/deploy.sh` takes the disk image from `target/package`, or the one
given with `AVE_DMG=<path>`, and announces the version in its file name. From then
on **the app in `legacy/` also offers this one as its update**.

It also publishes the source of FFmpeg (`ffmpeg-<version>.tar.xz` from
`target/package`) at `/downloads/`, where the download page links to it. Its
license asks for that, so deploy after the first build with a new FFmpeg.

It refuses a disk image older than the version already announced. The app in
`legacy/` is a second download for buyers, uploaded with `AVE_LEGACY_DMG=<path>`
and never announced.
