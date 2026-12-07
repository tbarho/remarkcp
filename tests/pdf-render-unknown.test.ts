import { PDFDocument } from "pdf-lib";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
});

// own file: resetModules gives pdf-render a second RemarkableError class
it("logs a non-Error failure as unknown", async () => {
  const unpdf = await import("unpdf");
  const doc = await PDFDocument.create();
  doc.addPage([300, 400]);
  const pdf = await doc.save();;
  const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.doMock("unpdf", () => ({ ...unpdf, renderPageAsImage: () => Promise.reject("boom") }));
  try {
    vi.resetModules();
    const { renderPdfBackground: render } = await import("@/lib/remarkable/pdf-render");
    await expect(render(pdf, 1)).rejects.toMatchObject({ message: "pdf render failed" });
    expect(spy).toHaveBeenCalledWith("render_page: pdf render failed", "unknown");
  } finally {
    vi.doUnmock("unpdf");
  }
});
