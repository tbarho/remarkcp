import { PDFDocument } from "pdf-lib";
import type { Seed } from "./fake-cloud";
import { PAGE1, PAGE2, devicePage } from "./device-page";

export const ROLL = "40000000-0000-0000-0000-000000000000";

export async function pdfBytes(sizes: [number, number][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const size of sizes) doc.addPage(size);
  return doc.save();
}

// A PDF document as the tablet keeps it once opened: cPages rows (redir = PDF page) and an ink file for page 1.
export async function pdfSeed(
  opts: {
    id?: string;
    schema?: "3" | "4";
    pdf?: Uint8Array | null;
    ink?: boolean;
    content?: Record<string, unknown>;
    meta?: Record<string, unknown>;
  } = {},
): Promise<Seed> {
  const id = opts.id ?? ROLL;
  const files: Record<string, string | Uint8Array> = {
    [`${id}.content`]: JSON.stringify(
      opts.content ?? {
        fileType: "pdf",
        pageCount: 2,
        cPages: {
          pages: [
            { id: PAGE1, idx: { timestamp: "1:2", value: "ba" }, redir: { timestamp: "1:2", value: 0 } },
            { id: PAGE2, idx: { timestamp: "1:2", value: "bb" }, redir: { timestamp: "1:2", value: 1 } },
          ],
          uuids: [{ first: "9f1c2a3b-4d5e-4f60-8a7b-0c1d2e3f4a5b", second: 1 }],
        },
      },
    ),
  };
  if (opts.ink !== false) files[`${id}/${PAGE1}.rm`] = devicePage();
  if (opts.pdf !== null) files[`${id}.pdf`] = opts.pdf ?? (await pdfBytes([[300, 400], [200, 500]]));
  return {
    id,
    meta: opts.meta ?? { visibleName: "Rolling", type: "DocumentType", parent: "", version: 4, lastModified: "1700000000000" },
    files,
    schema: opts.schema,
  };
}
