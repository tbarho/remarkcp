import { PDFDocument } from "pdf-lib";
import { assertAllowed } from "./backup";
import { invalid } from "./stroke-write";
import { uploadDocument } from "./write";
import { decodePng, pngSize } from "../rm/image";

// The longest side of the PDF page in points (A4's); smaller images keep 1 pixel = 1 point.
const MAX_PT = 842;

export type AddImageInput = { id: string; png: string; expectedPageCount: number; title?: string; parent?: string };

// "Image 2026-12-16 09:30" in UTC
const defaultTitle = () => `Image ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;

// Adds the PNG to pdf as a page of its own, filling it.
export async function addPngPage(pdf: PDFDocument, base64: string) {
  const png = decodePng(base64);
  const { width, height } = pngSize(png);
  let image: Awaited<ReturnType<typeof pdf.embedPng>>;
  try {
    image = await pdf.embedPng(png);
  } catch {
    throw invalid("unreadable PNG");
  }
  const scale = Math.min(1, MAX_PT / Math.max(width, height));
  const page = pdf.addPage([width * scale, height * scale]);
  page.drawImage(image, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
  return { width, height };
}

// Saves the PNG as its own one page PDF document (a new id, never an overwrite). The notebook id
// only has to be allowlisted; the notebook is not read or changed, and expectedPageCount is unused.
export async function addImagePage(input: AddImageInput) {
  assertAllowed(input.id);
  const pdf = await PDFDocument.create();
  const { width, height } = await addPngPage(pdf, input.png);
  const bytes = await pdf.save();
  const title = input.title ?? defaultTitle();
  const { id } = await uploadDocument({
    title,
    parent: input.parent,
    content: Buffer.from(bytes).toString("base64"),
    format: "pdf",
  });
  return { id, title, parent: input.parent ?? "", imageWidth: width, imageHeight: height, pdfBytes: bytes.length };
}
