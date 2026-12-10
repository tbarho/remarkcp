// In-memory stand-in for the @vercel/blob calls the backup code makes.
export const blobStore = new Map<string, Buffer>();
export const blobCalls: { op: "put" | "get"; key: string; opts: unknown }[] = [];
// next N calls throw
export const blobFail = { put: 0, get: 0 };
// Replaces what get returns for a key: bytes, null (missing) or "304".
export const blobHook = { get: undefined as ((key: string) => Buffer | null | "304" | undefined) | undefined };

export async function put(key: string, body: Buffer, opts: unknown) {
  blobCalls.push({ op: "put", key, opts });
  if (blobFail.put > 0) {
    blobFail.put--;
    throw new Error("blob put failed");
  }
  blobStore.set(key, Buffer.from(body));
  return { pathname: key };
}

export async function get(key: string, opts: unknown) {
  blobCalls.push({ op: "get", key, opts });
  if (blobFail.get > 0) {
    blobFail.get--;
    throw new Error("blob get failed");
  }
  const hooked = blobHook.get?.(key);
  if (hooked === "304") return { statusCode: 304, stream: null };
  const b = hooked === undefined ? blobStore.get(key) : hooked;
  return b ? { statusCode: 200, stream: new Response(new Uint8Array(b)).body } : null;
}

export function resetBlob() {
  blobStore.clear();
  blobCalls.length = 0;
  blobHook.get = undefined;
  blobFail.put = 0;
  blobFail.get = 0;
}
