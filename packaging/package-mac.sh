#!/bin/bash
# Makes the app for the Mac: target/package/AI Video Editor-<version>-arm64.dmg
#
#   packaging/package-mac.sh                                    signed, for this Mac
#   APPLE_KEYCHAIN_PROFILE=ave-notary packaging/package-mac.sh  also notarized
#   packaging/package-mac.sh --app                              only the app, for work:
#                                                               target/app/AI Video Editor.app
#
# Only with the second can other people open it without a warning: it sends the
# app to Apple, which takes some minutes. The profile is made once with
# `xcrun notarytool store-credentials`.
#
# SIGN=- signs without a certificate.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
source packaging/versions.sh
NAME="AI Video Editor"
# Not that of the app in legacy/, so that both can be on one Mac.
IDENTIFIER="com.aivideoeditor.native"
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)"
FF="$ROOT/target/ffmpeg/$FFMPEG"
ONLY_APP=
OUT="$ROOT/target/package"
if [[ "${1:-}" == --app ]]; then
  # Never in the place of one that was notarized.
  ONLY_APP=yes
  OUT="$ROOT/target/app"
  unset APPLE_KEYCHAIN_PROFILE
elif [[ $# -gt 0 ]]; then
  echo "usage: package-mac.sh [--app]" >&2
  exit 1
fi
APP="$OUT/$NAME.app"
DMG="$OUT/$NAME-$VERSION-arm64.dmg"

if [[ "$(uname -m)" != arm64 ]]; then
  echo "This makes the app for Apple Silicon, and only there" >&2
  exit 1
fi

packaging/build-ffmpeg.sh

echo "==> Building $NAME $VERSION"
# In a folder of its own: the usual one is linked with Homebrew's FFmpeg.
MACOSX_DEPLOYMENT_TARGET="$MACOS" FFMPEG_DIR="$FF" \
  RUSTFLAGS="-C link-arg=-Wl,-rpath,@executable_path/../Frameworks" \
  cargo build --release --locked -p ave-app --target-dir "$ROOT/target/shipped"

echo "==> Putting the app together"
rm -rf "$APP" "$DMG"
mkdir -p "$APP/Contents/"{MacOS,Frameworks,Resources}
cp "$ROOT/target/shipped/release/ave" "$APP/Contents/MacOS/ave"
cp packaging/icon.icns "$APP/Contents/Resources/icon.icns"
cp packaging/Credits.html "$APP/Contents/Resources/Credits.html"
python3 packaging/notices.py "$FF/licenses" "$APP/Contents/Resources/Licenses.txt"
for lib in avcodec avformat avutil swresample swscale; do
  # The name that the program asks for, such as libavcodec.63.dylib.
  wanted="$(otool -D "$FF/lib/lib$lib.dylib" | tail -1)"
  cp -L "$FF/lib/$(basename "$wanted")" "$APP/Contents/Frameworks/"
done

PLIST="$APP/Contents/Info.plist"
cp crates/ave-app/Info.plist "$PLIST"
add() { plutil -insert "$1" "-$2" "$3" "$PLIST"; }
add CFBundleIdentifier string "$IDENTIFIER"
add CFBundleDisplayName string "$NAME"
add CFBundleExecutable string ave
add CFBundleIconFile string icon
add CFBundlePackageType string APPL
add CFBundleInfoDictionaryVersion string 6.0
add CFBundleShortVersionString string "$VERSION"
add CFBundleVersion string "$VERSION"
add LSMinimumSystemVersion string "$MACOS"
add LSApplicationCategoryType string public.app-category.video
add NSHighResolutionCapable bool true
add NSLocalNetworkUsageDescription string \
  "To reach AI models and ComfyUI on other computers in your network."

echo "==> Checking it"
for file in "$APP/Contents/MacOS/ave" "$APP/Contents/Frameworks/"*; do
  strangers="$(otool -L "$file" | tail -n +2 | awk '{print $1}' \
    | grep -vE '^(/System/Library/|/usr/lib/|@rpath/lib(av|sw))' || true)"
  if [[ -n "$strangers" ]]; then
    echo "$(basename "$file") needs files that other Macs do not have:" >&2
    echo "$strangers" >&2
    exit 1
  fi
  needs="$(otool -l "$file" | awk '/LC_BUILD_VERSION/{b=1} b&&/minos/{print $2; exit}')"
  if [[ "$needs" != "$MACOS" ]]; then
    echo "$(basename "$file") needs macOS $needs instead of $MACOS" >&2
    exit 1
  fi
done

echo "==> Signing"
if [[ -z "${SIGN:-}" ]]; then
  SIGN="$(security find-identity -v -p codesigning \
    | sed -n 's/.*"\(Developer ID Application: .*\)"/\1/p' | head -1)"
  SIGN="${SIGN:--}"
fi
if [[ "$SIGN" == - ]]; then
  echo "    without a certificate: only for this Mac"
  # Without a certificate the app and its libraries have no maker in common,
  # which the hardened runtime asks for.
  how=(--force --sign -)
else
  echo "    as $SIGN"
  # The time comes from Apple, and only matters to others.
  when="${ONLY_APP:+=none}"
  how=(--force "--timestamp$when" --options runtime --sign "$SIGN")
fi
codesign "${how[@]}" "$APP/Contents/Frameworks/"*
codesign "${how[@]}" --entitlements packaging/entitlements.plist "$APP"
codesign --verify --deep --strict "$APP"

if [[ -n "$ONLY_APP" ]]; then
  echo "==> Done: $APP"
  exit 0
fi

# notarize <file>: has Apple check it.
notarize() {
  xcrun notarytool submit "$1" --keychain-profile "$APPLE_KEYCHAIN_PROFILE" --wait \
    | tee "$OUT/notarization.txt"
  grep -q "status: Accepted" "$OUT/notarization.txt"
}

if [[ -n "${APPLE_KEYCHAIN_PROFILE:-}" ]]; then
  if [[ "$SIGN" == - ]]; then
    echo "Apple only takes apps that are signed with a certificate" >&2
    exit 1
  fi
  echo "==> Sending the app to Apple"
  ditto -c -k --keepParent "$APP" "$OUT/app.zip"
  notarize "$OUT/app.zip"
  rm "$OUT/app.zip"
  xcrun stapler staple "$APP"
fi

echo "==> Making the disk image"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
ditto "$APP" "$STAGE/$NAME.app"
ln -s /Applications "$STAGE/Applications"
hdiutil create -quiet -volname "$NAME" -srcfolder "$STAGE" -fs HFS+ -format ULFO "$DMG"
[[ "$SIGN" == - ]] || codesign --force --timestamp --sign "$SIGN" "$DMG"
if [[ -n "${APPLE_KEYCHAIN_PROFILE:-}" ]]; then
  echo "==> Sending the disk image to Apple"
  notarize "$DMG"
  xcrun stapler staple "$DMG"
  spctl -a -t open --context context:primary-signature "$DMG"
fi

# The LGPL asks to offer the source of FFmpeg together with the app.
cp "$ROOT/target/ffmpeg/sources/$(basename "$FFMPEG_FROM")" "$OUT/"
(cd "$OUT" && shasum -a 256 "$(basename "$DMG")" > "SHA256SUMS-$VERSION.txt")
echo "==> Done: $DMG"
[[ -n "${APPLE_KEYCHAIN_PROFILE:-}" ]] || echo "    Not notarized, so not for other people yet"
