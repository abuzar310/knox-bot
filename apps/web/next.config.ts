import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@knox/shared", "@knox/config", "@knox/db"],
  // dashboard pages are about one signed-in person: never kept by a cache, never shown inside another site
  async headers() {
    return [
      {
        source: "/dashboard/:path*",
        headers: [
          { key: "Cache-Control", value: "private, no-store" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        ],
      },
    ];
  },
};

export default nextConfig;
