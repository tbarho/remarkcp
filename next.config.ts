import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["unpdf", "@resvg/resvg-wasm"],
  outputFileTracingIncludes: {
    "/mcp": [
      "./node_modules/@resvg/resvg-wasm/index_bg.wasm",
      "./node_modules/.pnpm/@resvg+resvg-wasm@*/node_modules/@resvg/resvg-wasm/index_bg.wasm",
    ],
    "/api/index": [
      "./node_modules/@resvg/resvg-wasm/index_bg.wasm",
      "./node_modules/.pnpm/@resvg+resvg-wasm@*/node_modules/@resvg/resvg-wasm/index_bg.wasm",
    ],
  },
};

export default nextConfig;
