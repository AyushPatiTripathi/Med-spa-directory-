import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["pg", "@duckdb/node-api"],
};

export default nextConfig;
