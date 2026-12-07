import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const self = fileURLToPath(import.meta.url);
const nbId = "33333333-3333-3333-3333-333333333333";
const pageId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1";
const SECRET = "smoke-secret";
const USER_TOKEN_URL =
  "https://webapp-prod.cloud.remarkable.engineering/token/json/2/user/new";
const ROOT_URL = "https://internal.cloud.remarkable.com/sync/v4/root";
const FILES_URL = "https://internal.cloud.remarkable.com/sync/v3/files";
const pdfId = "44444444-4444-4444-4444-444444444444";
const pdfPageId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name.endsWith(".js")) out.push(p);
  }
  return out;
}

function checkChunks() {
  const files = walk(".next/server").filter((p) => {
    const src = readFileSync(p, "utf8");
    return src.includes("index_bg.wasm");
  });
  if (!files.length) {
    throw new Error("no compiled file mentions index_bg.wasm");
  }
  for (const p of files) {
    const src = readFileSync(p, "utf8");
    if (/dirname\)\(\d+\)/.test(src)) {
      throw new Error(`turbopack rewrote wasm path to a module id in ${p}`);
    }
  }
}

async function mockFetch() {
  const { PDFDocument } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  doc.addPage([400, 300]);
  const pdfBytes = await doc.save();
  const pdfHash = "e".repeat(64);
  const pdfDocHash = "f".repeat(64);
  const pdfMetaHash = "1".repeat(64);
  const pdfContentHash = "2".repeat(64);
  const rootHash = "a".repeat(64);
  const nbHash = "b".repeat(64);
  const metaHash = "c".repeat(64);
  const contentHash = "d".repeat(64);
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === USER_TOKEN_URL) return new Response("fixture-user-token");
    if (url === ROOT_URL) return new Response(JSON.stringify({ hash: rootHash }));
    if (url === `${FILES_URL}/${rootHash}`) {
      return new Response(`3\n${nbHash}:0:${nbId}:0:1\n${pdfDocHash}:0:${pdfId}:0:1\n`);
    }
    if (url === `${FILES_URL}/${pdfDocHash}`) {
      return new Response(
        `3\n${pdfMetaHash}:0:${pdfId}.metadata:0:1\n${pdfContentHash}:0:${pdfId}.content:0:1\n${pdfHash}:0:${pdfId}.pdf:0:${pdfBytes.length}\n`,
      );
    }
    if (url === `${FILES_URL}/${pdfMetaHash}`) {
      return new Response(
        JSON.stringify({ visibleName: "Smoke pdf", type: "DocumentType", parent: "", lastModified: "1700000000000", deleted: false }),
      );
    }
    if (url === `${FILES_URL}/${pdfContentHash}`) {
      return new Response(
        JSON.stringify({ fileType: "pdf", cPages: { pages: [{ id: pdfPageId, idx: { value: "aa" }, redir: { value: 0 } }] } }),
      );
    }
    if (url === `${FILES_URL}/${pdfHash}`) return new Response(pdfBytes);
    if (url === `${FILES_URL}/${nbHash}`) {
      return new Response(
        `3\n${metaHash}:0:${nbId}.metadata:0:1\n${contentHash}:0:${nbId}.content:0:1\n`,
      );
    }
    if (url === `${FILES_URL}/${metaHash}`) {
      return new Response(
        JSON.stringify({
          visibleName: "Smoke notes",
          type: "DocumentType",
          parent: "",
          lastModified: "1700000000000",
          deleted: false,
        }),
      );
    }
    if (url === `${FILES_URL}/${contentHash}`) {
      return new Response(
        JSON.stringify({ fileType: "notebook", pageCount: 1, pages: [pageId] }),
      );
    }
    throw new Error(`unexpected url ${url}`);
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") {
        s.close();
        reject(new Error("no port"));
        return;
      }
      const port = addr.port;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on("error", reject);
  });
}

function parseRpc(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const line = trimmed.split("\n").find((entry) => entry.startsWith("data:"));
  if (!line) throw new Error(`not JSON-RPC: ${trimmed.slice(0, 200)}`);
  return JSON.parse(line.slice(5).trim());
}

async function rpc(port, body) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${SECRET}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  return parseRpc(text);
}

async function waitReady(port, child) {
  const deadline = Date.now() + 30_000;
  let last = "";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`next start exited ${child.exitCode}: ${last}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        headers: { authorization: `Bearer ${SECRET}` },
      });
      if (res.status === 405) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server not ready: ${last}`);
}

async function main() {
  checkChunks();
  const port = await freePort();
  const logs = [];
  const nextBin = createRequire(import.meta.url).resolve("next/dist/bin/next");
  const child = spawn(process.execPath, [nextBin, "start"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      REMARKCP_AUTH_SECRET: SECRET,
      REMARKABLE_TOKEN: "smoke-token",
      REMARKCP_SMOKE: "preload",
      NODE_OPTIONS: `--import ${pathToFileURL(self).href}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (buf) => logs.push(buf.toString()));
  child.stderr.on("data", (buf) => logs.push(buf.toString()));
  try {
    await waitReady(port, child);
    await rpc(port, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "smoke", version: "0" },
      },
    });
    const body = await rpc(port, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "render_page", arguments: { id: nbId, page: 1 } },
    });
    const result = body.result;
    if (!result || result.isError) {
      throw new Error(`render_page failed: ${JSON.stringify(result ?? body)}`);
    }
    const image = result.content?.find((part) => part.type === "image");
    const png = Buffer.from(image?.data ?? "", "base64");
    if (!png.subarray(0, 8).equals(PNG)) {
      throw new Error("render_page did not return a PNG");
    }
    console.log("smoke-render-page: png ok");
    // a 4:3 PDF page renders 1600x1200, not the 900x1200 frame of a notebook
    const pdfBody = await rpc(port, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "render_page", arguments: { id: pdfId, page: 1 } },
    });
    const pdfImage = pdfBody.result?.content?.find((part) => part.type === "image");
    const pdfPng = Buffer.from(pdfImage?.data ?? "", "base64");
    if (!pdfPng.subarray(0, 8).equals(PNG) || pdfPng.readUInt32BE(16) !== 1600) {
      throw new Error(`render_page pdf failed: ${JSON.stringify(pdfBody.result ?? pdfBody).slice(0, 300)}`);
    }
    console.log("smoke-render-page: pdf background ok");
  } catch (err) {
    process.stderr.write(logs.join(""));
    throw err;
  } finally {
    child.kill("SIGKILL");
    child.stdout.destroy();
    child.stderr.destroy();
    await new Promise((r) => {
      if (child.exitCode !== null) return r();
      child.once("exit", r);
      setTimeout(r, 1000);
    });
  }
}

if (process.env.REMARKCP_SMOKE === "preload") await mockFetch();
else await main();
