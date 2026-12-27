import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ["@twiggy/server", "@twiggy/db", "@twiggy/contracts", "@twiggy/policy"],
  serverExternalPackages: [
    "@electric-sql/pglite",
    "ws",
    "@neondatabase/serverless",
    "@modelcontextprotocol/sdk",
    "express",
    "@google/genai",
  ],
  webpack(config) {
    config.resolve.extensionAlias = {
      ...(config.resolve.extensionAlias ?? {}),
      ".js": [".ts", ".tsx", ".js"],
    };
    return config;
  },
  async rewrites() {
    return [];
  },
};

export default nextConfig;
