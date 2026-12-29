import type { Box, Matrix } from './cdr-geometry.js';

type Element = {
  layer: string; type: string; bounds: Box | undefined;
  png: string | undefined; closed: boolean | undefined; printable: boolean;
  matrix: Matrix;
};
type Layout = { page: number; raster: Box; matrix: Matrix; paths: Box[]; print: boolean };
const tolerance = 0.1;

// Restrict matching to one shared bitmap resource in the same model.
// Layer names identify the production role only, never the source artwork.
function classify(page: number, elements: Element[], blobCount: number) {
  const pictures = elements.filter(e => e.type === 'bitmap');
  const pic = pictures[0];
  if (pictures.length !== 1 || !pic?.bounds || !pic.printable || !pic.png) return;
  const match = /^blob:(\d+)$/.exec(pic.png);
  if (!match || Number(match[1]) >= blobCount) return;
  const print = pic.layer === 'Print Data';
  const paths: Box[] = [];
  let marks = false;
  for (const e of elements) {
    if (e === pic || e.type === 'group') continue;
    if (print && e.layer === 'Marks') { marks = true; continue; }
    if (print && e.layer === 'Barcode') continue;
    if (e.type !== 'path' || !e.closed || !e.bounds || (print && e.layer !== 'CutContour')) return;
    paths.push(e.bounds);
  }
  if (!paths.length || paths.length > 1000 || (print && !marks)) return;
  return { resource: pic.png, layout: { page, raster: pic.bounds, matrix: pic.matrix, paths, print } };
}

function compare(source: Layout, print: Layout) {
  if (source.paths.length !== print.paths.length) return;
  // Equal boxes alone cannot distinguish a reflected bitmap.
  for (const k of [0, 1, 2, 3] as const)
    if (Math.abs(source.matrix[k]-print.matrix[k]) > 1e-8) return;
  const a = source.raster, b = print.raster;
  const dx = b.x0-a.x0, dy = b.y0-a.y0;
  const error = (p: Box, q: Box) => Math.max(Math.abs(q.x0-p.x0-dx), Math.abs(q.x1-p.x1-dx),
    Math.abs(q.y0-p.y0-dy), Math.abs(q.y1-p.y1-dy));
  let max = error(a, b);
  if (max > tolerance) return;
  const used = new Set<Box>();
  for (const p of source.paths) {
    const matches = print.paths.filter(q => error(p, q) <= tolerance);
    const q = matches[0];
    if (!q || matches.length !== 1 || used.has(q)) return;
    used.add(q);
    max = Math.max(max, error(p, q));
  }
  return { source_page: source.page, print_page: print.page, contour_count: used.size,
    same_bitmap: true, max_deviation_mm: max };
}

export class VersionCheck {
  private readonly layouts = new Map<string, Layout[]>();
  private elements: Element[] = [];

  add(element: Element) { this.elements.push(element); }

  finishPage(page: number, blobCount: number) {
    const candidate = classify(page, this.elements, blobCount);
    this.elements = [];
    if (!candidate) return;
    const { resource, layout } = candidate;
    const layouts = this.layouts.get(resource) ?? [];
    layouts.push(layout);
    this.layouts.set(resource, layouts);
  }

  candidates() {
    const results = [];
    for (const layouts of this.layouts.values()) {
      if (layouts.length !== 2) continue;
      const source = layouts.find(l => !l.print), print = layouts.find(l => l.print);
      if (!source || !print) continue;
      const result = compare(source, print);
      if (result) results.push(result);
      if (results.length === 100) break;
    }
    return results;
  }
}
