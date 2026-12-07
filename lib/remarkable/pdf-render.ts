import { RemarkableError } from "./index";

const RM_WIDTH = 1404;
const RM_HEIGHT = 1872;
const RENDER_HEIGHT = 1200;
const MAX_RENDER_WIDTH = 2400;

export type PdfBackground = {
  // data: URI of the rasterized PDF page
  href: string;
  // the PDF page area in ink units: x spans -width/2..width/2, y spans 0..height
  width: number;
  height: number;
};

// Assumption: the tablet scales a PDF page uniformly so it covers the 1404x1872
// frame (x centred on 0, y from the top). A 3:4 page fills the frame; a wider page is
// fitted to the height so its ink reaches beyond -702..702; a taller page is fitted to
// the width so its ink runs below 1872.
// shortcut: customZoom*, zoomMode and orientation in .content are ignored, so pages the
// user zoomed or rotated on the tablet may be offset.
export function inkPageSize(pdfWidth: number, pdfHeight: number): { width: number; height: number } {
  const scale = Math.max(RM_WIDTH / pdfWidth, RM_HEIGHT / pdfHeight);
  return { width: pdfWidth * scale, height: pdfHeight * scale };
}

// Returns null when the PDF has no such page (an inserted blank page).
export async function renderPdfBackground(
  pdf: Uint8Array,
  pageNumber: number,
): Promise<PdfBackground | null> {
  const { getDocumentProxy, renderPageAsImage } = await import("unpdf");
  let doc: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    doc = await getDocumentProxy(pdf);
    if (pageNumber > doc.numPages) return null;
    const viewport = (await doc.getPage(pageNumber)).getViewport({ scale: 1 });
    const scale = Math.min(RENDER_HEIGHT / viewport.height, MAX_RENDER_WIDTH / viewport.width);
    const png = await renderPageAsImage(doc, pageNumber, {
      canvasImport: () => import("@napi-rs/canvas"),
      scale,
    });
    return {
      href: `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
      ...inkPageSize(viewport.width, viewport.height),
    };
  } catch {
    throw new RemarkableError("unavailable", 0, "pdf render failed");
  } finally {
    await doc?.loadingTask.destroy();
  }
}
