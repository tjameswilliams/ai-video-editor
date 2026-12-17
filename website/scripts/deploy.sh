#!/bin/bash
# Build and ship the AI Video Editor site. Infra via CDK, content via s3
# sync, then a CloudFront invalidation. Same pattern (and AWS profile) as
# the Remote for OpenCode site.
#
#   website/scripts/deploy.sh
#
# Until the product domain is registered and has a hosted zone, deploy with
# SITE_DOMAIN unset — the stack serves on the CloudFront domain alone. Once
# the zone exists: SITE_DOMAIN=yourdomain.com website/scripts/deploy.sh
set -euo pipefail

PROFILE="${AWS_PROFILE_OVERRIDE:-radius}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(cd "$ROOT/.." && pwd)"
# The notarized DMG from packaging/package-mac.sh (the Rust app). The legacy
# app's is in legacy/build/pack-staging/release: pass it with AVE_DMG. Uploaded to the PRIVATE
# fulfillment bucket; buyers get short-lived presigned URLs from the sales
# Lambda after Stripe verifies payment.
DMG="${AVE_DMG:-$(ls -t "$REPO"/target/package/*.dmg 2>/dev/null | head -1)}"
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

if [ -n "$DMG" ] && [ -f "$DMG" ]; then
  echo "==> Uploading desktop binary to fulfillment bucket ($(du -h "$DMG" | cut -f1 | tr -d ' '))"
  aws s3 cp "$DMG" "s3://$FULFILLMENT_BUCKET/releases/AIVideoEditor.dmg" \
    --content-type application/x-apple-diskimage \
    --profile "$PROFILE" \
    --region us-east-1

  # Publish the update feed the app polls (GET /api/update-check). The version
  # comes from the DMG filename ("AI Video Editor-<version>-arm64.dmg"), not
  # the repo's package.json, so the feed can never announce a version whose
  # binary was not actually shipped.
  DMG_VERSION="$(basename "$DMG" | sed -nE 's/^AI Video Editor-([0-9]+\.[0-9]+\.[0-9]+)-.*\.dmg$/\1/p')"
  if [ -n "$DMG_VERSION" ]; then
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
    echo "==> WARNING: could not parse version from DMG filename; latest.json not updated"
  fi
else
  echo "==> No dmg found, skipping binary and update feed (set AVE_DMG to override)"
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
