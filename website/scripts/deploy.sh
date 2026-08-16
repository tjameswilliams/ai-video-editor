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
# The notarized DMG from scripts/package-mac.sh. Uploaded to the PRIVATE
# fulfillment bucket; buyers get short-lived presigned URLs from the sales
# Lambda after Stripe verifies payment.
DMG="${AVE_DMG:-$(ls "$REPO"/build/pack-staging/release/*.dmg 2>/dev/null | head -1)}"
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
# --exclude downloads/*: releases are uploaded below and must survive a
# --delete sync of the site content.
aws s3 sync "$ROOT/dist" "s3://$BUCKET" \
  --delete \
  --exclude "downloads/*" \
  --profile "$PROFILE" \
  --region us-east-1

if [ -n "$DMG" ] && [ -f "$DMG" ]; then
  echo "==> Uploading desktop binary to fulfillment bucket ($(du -h "$DMG" | cut -f1 | tr -d ' '))"
  aws s3 cp "$DMG" "s3://$FULFILLMENT_BUCKET/releases/AIVideoEditor.dmg" \
    --content-type application/x-apple-diskimage \
    --profile "$PROFILE" \
    --region us-east-1
else
  echo "==> No dmg found, skipping binary (set AVE_DMG to override)"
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
