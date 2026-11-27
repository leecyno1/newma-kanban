const maps = import.meta.glob<string>("@pdfjs-cmaps/*.bcmap", { eager: true, query: "?url&no-inline", import: "default" });

/** Only fetch PDF.js' bundled CMaps, never a URL supplied by the PDF. */
export class PdfCMapReaderFactory {
  async fetch({ name }: { name: string }) {
    const url = Object.entries(maps).find(([path]) => path.endsWith(`/${name}.bcmap`))?.[1];
    if (!url) throw new Error("Unsupported PDF character map");
    const response = await fetch(url);
    if (!response.ok) throw new Error("PDF character map unavailable");
    return { cMapData: new Uint8Array(await response.arrayBuffer()), isCompressed: true };
  }
}
