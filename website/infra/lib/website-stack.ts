import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as lambdaNode from "aws-cdk-lib/aws-lambda-nodejs";
import * as iam from "aws-cdk-lib/aws-iam";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

export interface WebsiteStackProps extends cdk.StackProps {
  /**
   * Custom domain (e.g. "aivideoeditor.app"). Requires the Route 53 hosted
   * zone that registering the domain creates; www is aliased alongside the
   * apex. Omit to deploy on the CloudFront domain only.
   */
  domainName?: string;
  /**
   * Site origin (e.g. the CloudFront URL) used by the sales Lambda for
   * Stripe success/cancel URLs when a request carries no Origin/Referer.
   * Ignored when domainName is set.
   */
  siteUrlFallback?: string;
}

/**
 * Static site on S3 + CloudFront — same shape as the Remote for OpenCode
 * site: a private bucket only CloudFront can read, clean URLs via a
 * CloudFront Function, and a `/downloads` prefix for release artifacts.
 *
 * The Stripe checkout/webhook Lambda will be added to this stack behind an
 * `/api/*` additional behavior (FunctionUrlOrigin + CACHING_DISABLED), which
 * keeps the API same-origin and sidesteps CORS entirely.
 */
export class WebsiteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: WebsiteStackProps) {
    super(scope, id, props);

    const siteBucket = new s3.Bucket(this, "SiteBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // Releases live under /downloads; losing the bucket would break every
      // published download link.
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // /download -> /download.html, / -> /index.html. Keeps URLs clean while
    // the bucket holds Astro's `build.format: "file"` output.
    const urlRewrite = new cloudfront.Function(this, "UrlRewrite", {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(`
function handler(event) {
  var req = event.request;
  var uri = req.uri;
  if (uri.endsWith("/")) {
    req.uri = uri + "index.html";
  } else if (!uri.includes(".")) {
    req.uri = uri + ".html";
  }
  return req;
}
`),
    });

    // --- Sales: fulfillment bucket + checkout/download/webhook Lambda ---

    // Paid artifacts and purchase records. Deliberately NOT the site bucket:
    // the site bucket is world-readable through CloudFront's default
    // behavior, and this one must never be. Downloads are delivered as
    // short-lived presigned S3 URLs minted after payment verification.
    const fulfillmentBucket = new s3.Bucket(this, "FulfillmentBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const stripeKeyParam = "/ave/stripe/secret-key";
    const webhookSecretParam = "/ave/stripe/webhook-secret";

    const apiFn = new lambdaNode.NodejsFunction(this, "SalesApi", {
      entry: join(here, "..", "lambda", "api.mjs"),
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(15),
      environment: {
        FULFILLMENT_BUCKET: fulfillmentBucket.bucketName,
        DMG_KEY: "releases/AIVideoEditor.dmg",
        // The deprecated Electron app, for projects made before 0.2.
        LEGACY_DMG_KEY: "releases/AIVideoEditor-Legacy.dmg",
        PRICE_USD_CENTS: "7900",
        PRODUCT_NAME: "AI Video Editor",
        STRIPE_KEY_PARAM: stripeKeyParam,
        WEBHOOK_SECRET_PARAM: webhookSecretParam,
        ...(props.domainName
          ? { SITE_URL: `https://${props.domainName}` }
          : props.siteUrlFallback
            ? { SITE_URL: props.siteUrlFallback }
            : {}),
      },
      bundling: {
        format: lambdaNode.OutputFormat.ESM,
        // The AWS SDK v3 ships in the Node 22 runtime.
        externalModules: ["@aws-sdk/*"],
      },
    });
    fulfillmentBucket.grantRead(apiFn, "releases/*");
    fulfillmentBucket.grantPut(apiFn, "purchases/*");
    apiFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter${stripeKeyParam}`,
          `arn:aws:ssm:${this.region}:${this.account}:parameter${webhookSecretParam}`,
        ],
      }),
    );

    const apiUrl = apiFn.addFunctionUrl({
      // CloudFront fronts it; the URL itself is unguessable but unauthenticated.
      authType: lambda.FunctionUrlAuthType.NONE,
    });

    let certificate: acm.ICertificate | undefined;
    let zone: route53.IHostedZone | undefined;
    if (props.domainName) {
      zone = route53.HostedZone.fromLookup(this, "Zone", {
        domainName: props.domainName,
      });
      // CloudFront requires its certificate in us-east-1, which is where
      // this stack is pinned.
      certificate = new acm.Certificate(this, "Certificate", {
        domainName: props.domainName,
        subjectAlternativeNames: [`www.${props.domainName}`],
        validation: acm.CertificateValidation.fromDns(zone),
      });
    }

    const distribution = new cloudfront.Distribution(this, "Distribution", {
      defaultRootObject: "index.html",
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        functionAssociations: [
          {
            function: urlRewrite,
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
          },
        ],
      },
      additionalBehaviors: {
        // Sales API — same-origin so the static pages can link/fetch it with
        // no CORS. AllViewerExceptHostHeader forwards Origin/Referer (used to
        // build Stripe success URLs) while replacing Host with the Function
        // URL's own hostname, which Lambda URL auth requires.
        "/api/*": {
          origin: new origins.FunctionUrlOrigin(apiUrl),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        },
        // Free/public release artifacts, such as the source of the FFmpeg the
        // app ships with (the paid DMG lives in the private fulfillment
        // bucket): no URL rewriting, short
        // TTL so re-published files are picked up promptly.
        "/downloads/*": {
          origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: new cloudfront.CachePolicy(this, "DownloadsCache", {
            comment: "Short TTL so new releases are picked up quickly",
            defaultTtl: cdk.Duration.minutes(5),
            minTtl: cdk.Duration.seconds(0),
            maxTtl: cdk.Duration.hours(1),
          }),
        },
      },
      errorResponses: [
        // S3-with-OAC answers 403 (not 404) for missing keys, so both map to
        // the 404 page. Never applied to /api/*: the Lambda only emits 4xx
        // codes CloudFront doesn't rewrite (400/401/402/503) apart from its
        // JSON 404s, which acceptably render as this page in a browser.
        { httpStatus: 403, responseHttpStatus: 404, responsePagePath: "/404.html" },
        { httpStatus: 404, responseHttpStatus: 404, responsePagePath: "/404.html" },
      ],
      domainNames: props.domainName
        ? [props.domainName, `www.${props.domainName}`]
        : undefined,
      certificate,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
    });

    if (props.domainName && zone) {
      const target = route53.RecordTarget.fromAlias(
        new targets.CloudFrontTarget(distribution),
      );
      new route53.ARecord(this, "Apex", { zone, target });
      new route53.ARecord(this, "Www", { zone, recordName: "www", target });
      new route53.AaaaRecord(this, "ApexV6", { zone, target });
      new route53.AaaaRecord(this, "WwwV6", { zone, recordName: "www", target });
    }

    new cdk.CfnOutput(this, "SiteBucketName", { value: siteBucket.bucketName });
    new cdk.CfnOutput(this, "FulfillmentBucketName", { value: fulfillmentBucket.bucketName });
    new cdk.CfnOutput(this, "DistributionId", { value: distribution.distributionId });
    new cdk.CfnOutput(this, "SiteUrl", {
      value: props.domainName
        ? `https://${props.domainName}`
        : `https://${distribution.distributionDomainName}`,
    });
  }
}
