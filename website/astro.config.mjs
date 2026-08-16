import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";

const SITE = process.env.SITE_URL || "https://getaivideoeditor.com";

export default defineConfig({
  output: "static",
  site: SITE,
  trailingSlash: "never",
  integrations: [sitemap()],
  // Emit /download.html (not /download/index.html); pairs with the
  // CloudFront URL-rewrite function for clean URLs off a plain S3 origin.
  build: { format: "file" },
});
