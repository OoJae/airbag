import type { NextConfig } from "next";

/**
 * Static-export friendly: `next build` writes a fully static site to `out/`.
 * Pages that depend on the viewer (geofence, wallet, live odds) render on the client.
 */
const nextConfig: NextConfig = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  reactStrictMode: true,
  poweredByHeader: false,
};

export default nextConfig;
