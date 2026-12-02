import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["unpdf", "@resvg/resvg-wasm"],
};

export default nextConfig;
