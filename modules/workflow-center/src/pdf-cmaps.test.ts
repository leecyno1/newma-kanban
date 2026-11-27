import { afterEach, expect, it, vi } from "vitest";
import { PdfCMapReaderFactory } from "./pdf-cmaps";

afterEach(() => vi.unstubAllGlobals());

it("reads a bundled Chinese character map and returns compressed bytes", async () => {
  const fetchMap = vi.fn(async (_url: string) => new Response(new Uint8Array([1, 2, 3])));
  vi.stubGlobal("fetch", fetchMap);
  const result = await new PdfCMapReaderFactory().fetch({ name: "UniGB-UCS2-H" });
  expect(result.isCompressed).toBe(true);
  expect([...result.cMapData]).toEqual([1, 2, 3]);
  expect(fetchMap).toHaveBeenCalledOnce();
  expect(String(fetchMap.mock.calls[0]?.[0])).toContain("UniGB-UCS2-H");
});

it("rejects unknown maps without fetching an external URL", async () => {
  const fetchMap = vi.fn(); vi.stubGlobal("fetch", fetchMap);
  await expect(new PdfCMapReaderFactory().fetch({ name: "../../elsewhere" })).rejects.toThrow("Unsupported PDF character map");
  expect(fetchMap).not.toHaveBeenCalled();
});
