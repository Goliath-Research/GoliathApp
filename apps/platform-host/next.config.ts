import type { NextConfig } from "next";
import { buildBaselineSecurityHeaders } from "./src/server/http/security-headers";

const nextConfig: NextConfig = {
  output: "standalone",
  transpilePackages: ["@goliath/ui", "@goliath/client", "@goliath/platform-ui"],
  serverExternalPackages: ["pg"],
  async headers() {
    const isProduction = process.env.NODE_ENV === "production";
    return [
      {
        source: "/:path*",
        headers: buildBaselineSecurityHeaders(isProduction),
      },
    ];
  },
};

export default nextConfig;
