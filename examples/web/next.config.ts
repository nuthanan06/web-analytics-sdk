import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");

const config: NextConfig = {
  // The SDK is linked from packages/js-sdk and ships TypeScript source, importing its own files as
  // ./name.js (TypeScript's ESM style). Webpack maps those to .ts; Turbopack can't yet, so the
  // scripts run Next.js with --webpack.
  transpilePackages: ["web-analytics-sdk"],
  outputFileTracingRoot: repo,
  webpack(webpackConfig: { resolve: { extensionAlias?: Record<string, string[]> } }) {
    webpackConfig.resolve.extensionAlias = { ".js": [".ts", ".tsx", ".js"] };
    return webpackConfig;
  },
  async rewrites() {
    // Same origin for the API, so the browser needs no CORS for it.
    return [
      {
        source: "/api/:path*",
        destination: `${process.env.API_URL ?? "http://127.0.0.1:8100"}/api/:path*`,
      },
    ];
  },
};

export default config;
