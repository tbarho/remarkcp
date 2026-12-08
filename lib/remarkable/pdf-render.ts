import type { getDocumentProxy } from "unpdf";
import { RemarkableError } from "./index";

type PDFDocumentProxy = Awaited<ReturnType<typeof getDocumentProxy>>;

const RENDER_HEIGHT = 1200;
const MAX_RENDER_WIDTH = 2400;

export type PdfBackground = {
  // data: URI of the rasterized PDF page
  href: string;
  // the PDF page area in ink units: x spans -width/2..width/2, y spans 0..height
  width: number;
  height: number;
};

// Measured on device PDFs: the PDF page spans pt * 226/72 ink units in both directions
// (226 DPI screen, 72 pt per inch, the scale rmc uses), x centred on 0, y from 0 at the top.
// shortcut: customZoom*, zoomMode and orientation in .content are ignored; only portrait
// pages were verified on device.
export function inkPageSize(pdfWidth: number, pdfHeight: number): { width: number; height: number } {
  return { width: (pdfWidth * 226) / 72, height: (pdfHeight * 226) / 72 };
}

// Returns null when the PDF has no such page (an inserted blank page).
export async function rasterizePdfPage(
  doc: PDFDocumentProxy,
  pageNumber: number,
): Promise<PdfBackground | null> {
  if (pageNumber > doc.numPages) return null;
  const { renderPageAsImage } = await import("unpdf");
  const page = await doc.getPage(pageNumber);
  try {
    const viewport = page.getViewport({ scale: 1 });
    const scale = Math.min(RENDER_HEIGHT / viewport.height, MAX_RENDER_WIDTH / viewport.width);
    const png = await renderPageAsImage(doc, pageNumber, {
      canvasImport: () => import("@napi-rs/canvas"),
      scale,
    });
    return {
      href: `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
      ...inkPageSize(viewport.width, viewport.height),
    };
  } finally {
    // pdf.js keeps every decoded image of a rendered page until cleanup; a scan holds tens
    // of MB per page.
    page.cleanup();
  }
}

export async function renderPdfBackground(
  pdf: Uint8Array,
  pageNumber: number,
): Promise<PdfBackground | null> {
  const { getDocumentProxy } = await import("unpdf");
  let doc: PDFDocumentProxy | undefined;
  try {
    doc = await getDocumentProxy(pdf);
    return await rasterizePdfPage(doc, pageNumber);
  } catch (err) {
    console.warn(
      "render_page: pdf render failed",
      err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
    );
    throw new RemarkableError("unavailable", 0, "pdf render failed");
  } finally {
    await doc?.loadingTask.destroy();
  }
}
