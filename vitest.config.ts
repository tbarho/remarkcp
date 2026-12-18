import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(__dirname) },
  },
  test: {
    environment: "node",
    // Postgres-backed suites share one database.
    fileParallelism: false,
    coverage: {
      provider: "v8",
      include: [
        "app/api/index/route.ts",
        "app/mcp/route.ts",
        "app/mcp/append-tool.ts",
        "app/mcp/guard.ts",
        "app/mcp/results.ts",
        "app/mcp/stroke-tools.ts",
        "app/mcp/write-tools.ts",
        "lib/auth.ts",
        "lib/scope.ts",
        "lib/page-index/**/*.ts",
        "lib/remarkable/append.ts",
        "lib/remarkable/backup.ts",
        "lib/remarkable/library.ts",
        "lib/remarkable/index.ts",
        "lib/remarkable/pdf.ts",
        "lib/remarkable/pdf-ocr.ts",
        "lib/remarkable/page-add.ts",
        "lib/remarkable/pdf-render.ts",
        "lib/remarkable/stroke-write.ts",
        "lib/remarkable/text-write.ts",
        "lib/remarkable/write.ts",
        "lib/rm/font.ts",
        "lib/rm/image.ts",
        "lib/rm/index.ts",
        "lib/rm/png.ts",
        "lib/rm/text.ts",
        "lib/rm/write.ts",
      ],
      reporter: [["text", { skipFull: false }]],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    },
  },
});
