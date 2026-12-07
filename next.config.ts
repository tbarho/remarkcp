import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["unpdf", "pdfjs-dist", "@napi-rs/canvas", "@resvg/resvg-wasm"],
  outputFileTracingIncludes: {
    "/mcp": [
      "./node_modules/pdfjs-dist/standard_fonts/**",
      "./node_modules/pdfjs-dist/cmaps/**",
      "./node_modules/.pnpm/@napi-rs+canvas-*/node_modules/@napi-rs/canvas-*/*.node",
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
