#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { WebsiteStack } from "../lib/website-stack.js";

const app = new cdk.App();

// The stack id is the CloudFormation identity of the live bucket and
// distribution — renaming it later would destroy and recreate both,
// breaking every published download link. Chosen product-neutrally so a
// product rename never forces the issue (lesson from the sister site).
new WebsiteStack(app, "AveWebsite", {
  // us-east-1: CloudFront requires its ACM certificate there. The concrete
  // account id comes from the AWS profile at synth time; the hosted-zone
  // lookup needs it.
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: "us-east-1" },
  // Set once the product domain is registered and its hosted zone exists.
  // Until then the stack deploys on the CloudFront domain alone.
  domainName: process.env.SITE_DOMAIN || undefined,
  // Success/cancel-URL fallback for requests without Origin/Referer. Set by
  // deploy.sh from the previous deploy's outputs (the distribution URL is
  // only known after the first deploy); superseded by domainName when set.
  siteUrlFallback: process.env.SITE_URL_FALLBACK || undefined,
  description: "AI Video Editor marketing site: S3 + CloudFront static hosting",
});
