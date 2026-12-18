#!/bin/bash
# Build and ship the AI Video Editor site. Infra via CDK, content via s3
# sync, then a CloudFront invalidation. Same pattern (and AWS profile) as
# the Remote for OpenCode site.
#
#   website/scripts/deploy.sh                       site + newest Rust app DMG
#   AVE_DMG=skip website/scripts/deploy.sh          site only
#   AVE_LEGACY_DMG=<path> website/scripts/deploy.sh also the legacy app's DMG
#
# Until the product domain is registered and has a hosted zone, deploy with
# SITE_DOMAIN unset — the stack serves on the CloudFront domain alone. Once
# the zone exists: SITE_DOMAIN=yourdomain.com website/scripts/deploy.sh
set -euo pipefail

PROFILE="${AWS_PROFILE_OVERRIDE:-radius}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(cd "$ROOT/.." && pwd)"
# The notarized DMG from packaging/package-mac.sh (the Rust app). Uploaded to
# the PRIVATE fulfillment bucket; buyers get short-lived presigned URLs from the sales
# Lambda after Stripe verifies payment.
DMG="${AVE_DMG:-$(ls -t "$REPO"/target/package/*.dmg 2>/dev/null | head -1)}"
# The deprecated Electron app (legacy/build/pack-staging/release/*.dmg), served
# to buyers as a second download. Only uploaded when given; never announced in
# the update feed.
LEGACY_DMG="${AVE_LEGACY_DMG:-}"
# The FFmpeg inside the Rust app. Its source is published next to the site
# (the LGPL asks for that) and /download links to it.
FFMPEG="$(sed -n 's/^FFMPEG=//p' "$REPO/packaging/versions.sh")"
# Default to the registered production domain — deploying without it would
# strip the cert, aliases, and DNS records from the live distribution.
export SITE_DOMAIN="${SITE_DOMAIN:-getaivideoeditor.com}"

echo "==> Building site"
(cd "$ROOT" && npm run build)

# After the first deploy, feed the known distribution URL back in as the
# Lambda's Origin-less fallback for Stripe redirect URLs.
if [ -f "$ROOT/infra/outputs.json" ]; then
  export SITE_URL_FALLBACK="$(node -p "require('$ROOT/infra/outputs.json').AveWebsite.SiteUrl" 2>/dev/null || true)"
fi

echo "==> Deploying infra (profile: $PROFILE, domain: ${SITE_DOMAIN:-none — CloudFront URL only})"
(cd "$ROOT/infra" && npx cdk deploy AveWebsite \
  --require-approval never \
  --profile "$PROFILE" \
  --outputs-file outputs.json)

BUCKET=$(node -p "require('$ROOT/infra/outputs.json').AveWebsite.SiteBucketName")
FULFILLMENT_BUCKET=$(node -p "require('$ROOT/infra/outputs.json').AveWebsite.FulfillmentBucketName")
DIST_ID=$(node -p "require('$ROOT/infra/outputs.json').AveWebsite.DistributionId")
URL=$(node -p "require('$ROOT/infra/outputs.json').AveWebsite.SiteUrl")

echo "==> Syncing site to s3://$BUCKET"
# --exclude downloads/* and latest.json: releases and the update feed are
# uploaded below (or by a prior release deploy) and must survive a --delete
# sync of the site content.
aws s3 sync "$ROOT/dist" "s3://$BUCKET" \
  --delete \
  --exclude "downloads/*" \
  --exclude "latest.json" \
  --profile "$PROFILE" \
  --region us-east-1

# Only the Rust app's disk image ("AI Video Editor-<version>-arm64.dmg") goes
# to the main download, and the feed never goes backwards: either failing would
# mean the legacy app's disk image was given as AVE_DMG, and it would replace
# the Rust app for every buyer.
if [ -n "$DMG" ] && [ -f "$DMG" ]; then
  DMG_VERSION="$(basename "$DMG" | sed -nE 's/^AI Video Editor-([0-9]+\.[0-9]+\.[0-9]+)-.*\.dmg$/\1/p')"
  if [ -z "$DMG_VERSION" ]; then
    echo "==> $DMG is not named AI Video Editor-<version>-arm64.dmg. No disk image was uploaded." >&2
    echo "    For the legacy app use AVE_LEGACY_DMG=<path>." >&2
    exit 1
  fi
  PUBLISHED="$(aws s3 cp "s3://$BUCKET/latest.json" - --profile "$PROFILE" --region us-east-1 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).version||"")}catch{}})' || true)"
  if [ -n "$PUBLISHED" ] \
    && [ "$(printf '%s\n%s\n' "$PUBLISHED" "$DMG_VERSION" | sort -V | head -1)" != "$PUBLISHED" ]; then
    echo "==> $DMG is version $DMG_VERSION, older than the published $PUBLISHED. No disk image was uploaded." >&2
    echo "    For the legacy app use AVE_LEGACY_DMG=<path>." >&2
    exit 1
  fi
fi

if [ -n "$LEGACY_DMG" ]; then
  if [ ! -f "$LEGACY_DMG" ]; then
    echo "==> AVE_LEGACY_DMG is not a file: $LEGACY_DMG" >&2
    exit 1
  fi
  echo "==> Uploading the legacy app to the fulfillment bucket ($(du -h "$LEGACY_DMG" | cut -f1 | tr -d ' '))"
  aws s3 cp "$LEGACY_DMG" "s3://$FULFILLMENT_BUCKET/releases/AIVideoEditor-Legacy.dmg" \
    --content-type application/x-apple-diskimage \
    --profile "$PROFILE" \
    --region us-east-1
fi

if [ -n "$DMG" ] && [ -f "$DMG" ]; then
  echo "==> Uploading desktop binary to fulfillment bucket ($(du -h "$DMG" | cut -f1 | tr -d ' '))"
  aws s3 cp "$DMG" "s3://$FULFILLMENT_BUCKET/releases/AIVideoEditor.dmg" \
    --content-type application/x-apple-diskimage \
    --profile "$PROFILE" \
    --region us-east-1

  # Publish the update feed both apps poll. The version comes from the DMG
  # filename ("AI Video Editor-<version>-arm64.dmg"), not Cargo.toml, so the
  # feed can never announce a version whose binary was not actually shipped.
  SITE_ORIGIN="${SITE_DOMAIN:+https://$SITE_DOMAIN}"
  SITE_ORIGIN="${SITE_ORIGIN:-$URL}"
  LATEST_JSON="$(mktemp)"
  printf '{"version":"%s","url":"%s/download","publishedAt":"%s"}\n' \
    "$DMG_VERSION" "$SITE_ORIGIN" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$LATEST_JSON"
  echo "==> Publishing update feed latest.json (version $DMG_VERSION)"
  aws s3 cp "$LATEST_JSON" "s3://$BUCKET/latest.json" \
    --content-type application/json \
    --cache-control "public, max-age=300" \
    --profile "$PROFILE" \
    --region us-east-1
  rm -f "$LATEST_JSON"
else
  echo "==> No dmg found, skipping binary and update feed (set AVE_DMG to override)"
fi

# Made by packaging/package-mac.sh next to the DMG.
FFMPEG_SOURCE="$REPO/target/package/ffmpeg-$FFMPEG.tar.xz"
if [ -n "$DMG" ] && [ -f "$(dirname "$DMG")/ffmpeg-$FFMPEG.tar.xz" ]; then
  FFMPEG_SOURCE="$(dirname "$DMG")/ffmpeg-$FFMPEG.tar.xz"
fi
if [ -f "$FFMPEG_SOURCE" ]; then
  echo "==> Publishing the source of FFmpeg $FFMPEG"
  aws s3 cp "$FFMPEG_SOURCE" "s3://$BUCKET/downloads/ffmpeg-$FFMPEG.tar.xz" \
    --content-type application/x-xz \
    --profile "$PROFILE" \
    --region us-east-1
elif ! aws s3 ls "s3://$BUCKET/downloads/ffmpeg-$FFMPEG.tar.xz" --profile "$PROFILE" --region us-east-1 > /dev/null 2>&1; then
  echo "==> WARNING: /download links to the source of FFmpeg $FFMPEG, which is not published."
  echo "    Run packaging/package-mac.sh, then deploy again."
fi

echo "==> Invalidating CloudFront cache"
aws cloudfront create-invalidation \
  --distribution-id "$DIST_ID" \
  --paths "/*" \
  --profile "$PROFILE" \
  --no-cli-pager \
  --query 'Invalidation.Id' \
  --output text

echo "==> Live at $URL"
