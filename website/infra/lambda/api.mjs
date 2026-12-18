/**
 * Sales API for the AI Video Editor site, served through CloudFront at
 * /api/* (same-origin with the static site — no CORS).
 *
 *   GET  /api/checkout            -> 302 to Stripe-hosted Checkout
 *   GET  /api/download?session_id -> verify paid session, 302 to a
 *                                    presigned S3 URL for the DMG
 *        &edition=legacy          -> the same, for the deprecated Electron
 *                                    app, which opens projects made before 0.2
 *   POST /api/webhook             -> Stripe webhook; records purchases as
 *                                    JSON in the private fulfillment bucket
 *   GET  /api/health              -> { ok: true }
 *
 * No Stripe SDK: three REST calls and an HMAC signature check keep the
 * bundle dependency-free. Secrets come from SSM SecureString parameters
 * (STRIPE_KEY_PARAM / WEBHOOK_SECRET_PARAM), fetched lazily and cached for
 * the life of the execution environment — until they exist, /api/checkout
 * answers 503 rather than failing at deploy time.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { S3Client, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";

const s3 = new S3Client({});
const ssm = new SSMClient({});

const {
  FULFILLMENT_BUCKET,
  DMG_KEY = "releases/AIVideoEditor.dmg",
  LEGACY_DMG_KEY = "releases/AIVideoEditor-Legacy.dmg",
  PRICE_USD_CENTS = "7900",
  PRODUCT_NAME = "AI Video Editor",
  STRIPE_KEY_PARAM = "/ave/stripe/secret-key",
  WEBHOOK_SECRET_PARAM = "/ave/stripe/webhook-secret",
  /** Fallback site origin for success/cancel URLs when no Origin/Referer
      header is forwarded (e.g. curl). */
  SITE_URL = "",
} = process.env;

const paramCache = new Map();
async function secret(name) {
  if (paramCache.has(name)) return paramCache.get(name);
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    const value = res.Parameter?.Value ?? null;
    paramCache.set(name, value);
    return value;
  } catch {
    return null; // not created yet
  }
}

const json = (status, body, headers = {}) => ({
  statusCode: status,
  headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  body: JSON.stringify(body),
});
const redirect = (url) => ({
  statusCode: 302,
  headers: { location: url, "cache-control": "no-store" },
  body: "",
});

/** Site origin for redirect-back URLs: prefer the forwarded Origin/Referer
    (works on any domain the distribution answers for), fall back to env. */
function siteOrigin(headers) {
  const origin = headers.origin;
  if (origin && origin.startsWith("https://")) return origin;
  const referer = headers.referer;
  if (referer) {
    try {
      const u = new URL(referer);
      if (u.protocol === "https:") return u.origin;
    } catch {}
  }
  return SITE_URL || null;
}

async function stripe(path, form, key) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: form ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${key}`,
      ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
    },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || `Stripe ${path} failed (${res.status})`);
  }
  return data;
}

async function handleCheckout(headers) {
  const key = await secret(STRIPE_KEY_PARAM);
  if (!key) {
    return json(503, {
      error: "Payments aren't configured yet — the Stripe secret key SSM parameter is missing.",
    });
  }
  const origin = siteOrigin(headers);
  if (!origin) return json(400, { error: "Could not determine site origin for redirect URLs." });

  const session = await stripe(
    "checkout/sessions",
    {
      mode: "payment",
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][product_data][name]": PRODUCT_NAME,
      // Required by Managed Payments (Stripe as merchant of record, the
      // account default): prewritten downloadable software, personal use.
      "line_items[0][price_data][product_data][tax_code]": "txcd_10202000",
      "line_items[0][price_data][unit_amount]": PRICE_USD_CENTS,
      "line_items[0][quantity]": "1",
      success_url: `${origin}/thanks?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/download`,
      // The receipt email doubles as the customer's proof of purchase.
      customer_creation: "always",
    },
    key,
  );
  return redirect(session.url);
}

/** What /api/download can serve. Buyers get every edition with one purchase. */
const EDITIONS = {
  current: { key: DMG_KEY, filename: "AI Video Editor.dmg" },
  legacy: { key: LEGACY_DMG_KEY, filename: "AI Video Editor Legacy.dmg" },
};

async function handleDownload(query) {
  const sessionId = query.session_id;
  if (!sessionId || !/^cs_[a-zA-Z0-9_]+$/.test(sessionId)) {
    return json(400, { error: "Missing or malformed session_id." });
  }
  const name = query.edition ?? "current";
  if (!Object.hasOwn(EDITIONS, name)) return json(400, { error: "Unknown edition." });
  const edition = EDITIONS[name];
  const key = await secret(STRIPE_KEY_PARAM);
  if (!key) return json(503, { error: "Payments aren't configured yet." });

  let session;
  try {
    session = await stripe(`checkout/sessions/${sessionId}`, null, key);
  } catch {
    return json(404, { error: "That checkout session was not found." });
  }
  if (session.payment_status !== "paid") {
    return json(402, { error: "This session hasn't been paid." });
  }

  // A presigned URL to a missing file would hand the buyer an S3 error page.
  try {
    await s3.send(new HeadObjectCommand({ Bucket: FULFILLMENT_BUCKET, Key: edition.key }));
  } catch {
    return json(404, { error: "This download isn't available yet. Please try again later." });
  }

  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: FULFILLMENT_BUCKET,
      Key: edition.key,
      ResponseContentDisposition: `attachment; filename="${edition.filename}"`,
    }),
    { expiresIn: 60 * 60 * 24 }, // the /thanks link keeps working for a day per visit
  );
  return redirect(url);
}

/** Stripe webhook signature: v1 = HMAC-SHA256(secret, `${t}.${payload}`). */
function verifyStripeSignature(payload, header, whSecret) {
  const parts = Object.fromEntries(
    header.split(",").map((kv) => kv.split("=", 2)),
  );
  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !v1) return false;
  // 5-minute tolerance against replay.
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac("sha256", whSecret).update(`${t}.${payload}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(v1);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function handleWebhook(event) {
  const whSecret = await secret(WEBHOOK_SECRET_PARAM);
  if (!whSecret) return json(501, { error: "Webhook secret not configured." });

  const payload = event.isBase64Encoded
    ? Buffer.from(event.body ?? "", "base64").toString("utf8")
    : event.body ?? "";
  const sig = event.headers["stripe-signature"];
  if (!sig || !verifyStripeSignature(payload, sig, whSecret)) {
    return json(400, { error: "Bad signature." });
  }

  const evt = JSON.parse(payload);
  if (evt.type === "checkout.session.completed") {
    const s = evt.data.object;
    // Durable purchase record for support lookups and future licensing.
    await s3.send(
      new PutObjectCommand({
        Bucket: FULFILLMENT_BUCKET,
        Key: `purchases/${s.id}.json`,
        ContentType: "application/json",
        Body: JSON.stringify(
          {
            sessionId: s.id,
            paymentIntent: s.payment_intent,
            email: s.customer_details?.email ?? null,
            amountTotal: s.amount_total,
            currency: s.currency,
            createdAt: new Date(evt.created * 1000).toISOString(),
            livemode: evt.livemode,
          },
          null,
          2,
        ),
      }),
    );
  }
  return json(200, { received: true });
}

export const handler = async (event) => {
  // Lambda Function URL (payload v2) shapes.
  const path = event.rawPath ?? "/";
  const method = event.requestContext?.http?.method ?? "GET";
  const headers = Object.fromEntries(
    Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const query = event.queryStringParameters ?? {};

  try {
    if (path === "/api/health") return json(200, { ok: true });
    if (path === "/api/checkout" && (method === "GET" || method === "POST")) {
      return await handleCheckout(headers);
    }
    if (path === "/api/download" && method === "GET") return await handleDownload(query);
    if (path === "/api/webhook" && method === "POST") return await handleWebhook(event);
    return json(404, { error: "Not found." });
  } catch (err) {
    console.error("[api]", path, err);
    return json(500, { error: "Something went wrong on our side — nothing was charged. Try again in a minute." });
  }
};
