#!/usr/bin/env bash
# Cut a macOS release: version bump → notarized package → verify → checksum
# → git tag → GitHub Release with the DMG attached.
#
# Usage:
#   APPLE_KEYCHAIN_PROFILE=ave-notary scripts/release.sh patch   # 0.1.0 → 0.1.1
#   APPLE_KEYCHAIN_PROFILE=ave-notary scripts/release.sh minor
#   APPLE_KEYCHAIN_PROFILE=ave-notary scripts/release.sh 1.2.3   # explicit
#
# Escape hatches (use knowingly):
#   RELEASE_ALLOW_DIRTY=1        release from a dirty working tree
#   RELEASE_ALLOW_UNNOTARIZED=1  release without notarization credentials
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BUMP="${1:-}"
if [[ -z "$BUMP" ]]; then
  echo "Usage: scripts/release.sh <patch|minor|major|x.y.z>" >&2
  exit 1
fi

if [[ -z "${APPLE_KEYCHAIN_PROFILE:-}" && -z "${APPLE_ID:-}" && "${RELEASE_ALLOW_UNNOTARIZED:-}" != "1" ]]; then
  echo "Refusing to release an unnotarized build - set APPLE_KEYCHAIN_PROFILE (or RELEASE_ALLOW_UNNOTARIZED=1 to override)." >&2
  exit 1
fi

if [[ -n "$(git status --porcelain)" && "${RELEASE_ALLOW_DIRTY:-}" != "1" ]]; then
  echo "Working tree is dirty - commit or stash first (or RELEASE_ALLOW_DIRTY=1 to release anyway; the tag will not include uncommitted changes)." >&2
  exit 1
fi

echo "==> Bumping version ($BUMP)"
npm version "$BUMP" --no-git-tag-version > /dev/null
VERSION="$(node -p "require('./package.json').version")"
# The Rust app at the repository root uses v<version>.
TAG="legacy-v$VERSION"
echo "    version: $VERSION"

if git rev-parse "$TAG" > /dev/null 2>&1; then
  echo "Tag $TAG already exists." >&2
  exit 1
fi

echo "==> Building notarized package"
bash scripts/package-mac.sh

DMG="$ROOT/build/pack-staging/release/AI Video Editor Legacy-$VERSION-arm64.dmg"
APP="$ROOT/build/pack-staging/release/mac-arm64/AI Video Editor Legacy.app"
if [[ ! -f "$DMG" ]]; then
  echo "Expected DMG not found: $DMG" >&2
  exit 1
fi

echo "==> Verifying signature + notarization"
codesign --verify --strict "$APP"
if [[ "${RELEASE_ALLOW_UNNOTARIZED:-}" != "1" ]]; then
  xcrun stapler validate "$DMG"
  spctl -a -t open --context context:primary-signature -v "$DMG" 2>&1 | grep -q "accepted" \
    || { echo "Gatekeeper did not accept the DMG" >&2; exit 1; }
fi

echo "==> Writing checksum"
CHECKSUMS="$ROOT/build/pack-staging/release/SHA256SUMS-$VERSION.txt"
(cd "$(dirname "$DMG")" && shasum -a 256 "$(basename "$DMG")") > "$CHECKSUMS"
cat "$CHECKSUMS"

echo "==> Committing version bump + tagging $TAG"
git add package.json
git commit -m "release: $TAG

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
git tag "$TAG"
git push origin HEAD "$TAG"

echo "==> Creating GitHub release"
gh release create "$TAG" \
  --title "AI Video Editor (legacy) $VERSION" \
  --generate-notes \
  --latest=false \
  "$DMG" "$CHECKSUMS"

echo "==> Released $TAG"
gh release view "$TAG" --json url -q .url
