# AI Video Editor - website & sales stack

Astro static site + AWS CDK (S3, CloudFront, Lambda) + Stripe Checkout.
Forked from the Remote for OpenCode site's architecture; same AWS account
and profile (`radius`, us-east-1).

## Layout

- `src/` - Astro pages (index, download, thanks, privacy, 404)
- `infra/` - CDK stack `AveWebsite` (**never rename the stack id**: it owns
  the live bucket + distribution)
- `infra/lambda/api.mjs` - sales API (checkout / download / webhook), no
  dependencies, bundled by CDK at synth time
- `scripts/deploy.sh` - build + `cdk deploy` + S3 sync + DMG upload +
  CloudFront invalidation

## Deploy

```bash
website/scripts/deploy.sh                       # CloudFront-domain deploy
SITE_DOMAIN=yourdomain.com website/scripts/deploy.sh   # once the Route53 zone exists
```

## How selling works

1. "Buy" buttons link to `GET /api/checkout` → Lambda creates a Stripe
   Checkout Session ($79, configured in the stack's `PRICE_USD_CENTS`) and
   302s to Stripe's hosted page.
2. Stripe redirects back to `/thanks?session_id=cs_…`.
3. The Thanks page links `GET /api/download?session_id=…` → Lambda verifies
   `payment_status == "paid"` with Stripe, then 302s to a 24-hour presigned
   S3 URL for the DMG in the **private** fulfillment bucket.
4. `POST /api/webhook` (checkout.session.completed) writes a purchase
   record to `purchases/<session_id>.json` in the fulfillment bucket.

The DMG is never publicly reachable; only presigned URLs serve it.

## One-time Stripe setup (test mode first)

```bash
# 1. Secret key (sk_test_… first; repeat with sk_live_… to go live)
aws ssm put-parameter --profile radius --region us-east-1 \
  --name /ave/stripe/secret-key --type SecureString \
  --value sk_test_XXXX

# 2. In the Stripe dashboard → Developers → Webhooks, add endpoint:
#      https://getaivideoeditor.com/api/webhook
#    for event checkout.session.completed, then store its signing secret:
aws ssm put-parameter --profile radius --region us-east-1 \
  --name /ave/stripe/webhook-secret --type SecureString \
  --value whsec_XXXX
```

No redeploy needed after setting parameters - the Lambda reads them on
first use (a cold start after changing them picks up new values; force one
by saving the function config or waiting out the idle recycle).

Until the secret key exists, `/api/checkout` answers 503 with a clear
message; the rest of the site is unaffected.

## Test a purchase (Stripe test mode)

Visit `/download`, click Buy, pay with card `4242 4242 4242 4242`, any
future expiry/CVC. You should land on `/thanks` and the Download button
should stream the DMG. Check `purchases/` in the fulfillment bucket for the
webhook record (only if the webhook is registered).

## Price changes

`PRICE_USD_CENTS` in `infra/lib/website-stack.ts` (and the amounts shown in
`src/pages/index.astro` / `download.astro`), then deploy.
