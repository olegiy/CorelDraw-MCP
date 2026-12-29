import * as z from 'zod';
import { AutomationFailure } from './types.js';
import type { analyzeCdrSchema } from './tools.js';
import { compose, identity, pathView, rectBounds, union, type Box, type Matrix } from './cdr-geometry.js';
import { VersionCheck } from './cdr-versions.js';

type Selection = z.output<typeof analyzeCdrSchema>;
const point = z.object({ x: z.number(), y: z.number() });
const rect = z.object({ x0: z.number(), y0: z.number(), x1: z.number(), y1: z.number() });
const color = z.object({
  fill: z.string().max(48).optional(), model: z.string().max(48).optional(),
  r: z.number().optional(), g: z.number().optional(), b: z.number().optional(),
  c: z.number().optional(), m: z.number().optional(), y: z.number().optional(), k: z.number().optional(),
});
const span = z.object({
  text: z.string(), font_family: z.string().max(256), size_pt: z.number(),
  bold: z.boolean(), italic: z.boolean(), fill: color.nullish(),
});
const shape = z.object({
  name: z.string().nullish(), visible: z.boolean(), locked: z.boolean(),
  transform: z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]), fill: color,
  stroke: z.object({ color, width: z.number() }).nullable(),
  kind: z.object({
    type: z.string().regex(/^[a-z_]{1,48}$/),
    spans: z.array(span).optional(), rect: rect.optional(),
    origin: point.optional(), align: z.string().max(48).optional(),
    path: z.unknown().optional(), closed: z.boolean().optional(),
    png: z.string().optional(), width_px: z.number().optional(), height_px: z.number().optional(),
    children: z.array(z.unknown()).optional(), frame: z.unknown().optional(), contents: z.array(z.unknown()).optional(),
  }),
});
const layer = z.object({
  name: z.string(), visible: z.boolean(), printable: z.boolean(), locked: z.boolean(), shapes: z.array(z.unknown()),
});
const document = z.object({
  format_version: z.literal(2),
  pages: z.array(z.object({
    name: z.string().nullish(),
    size: z.object({ width: z.number().positive(), height: z.number().positive() }),
    layers: z.array(layer),
  })).min(1),
  master: z.array(layer), blobs: z.array(z.string()).optional(),
});

function bitmap(png: string | undefined, blobs: string[] | undefined) {
  const match = /^blob:(\d+)$/.exec(png ?? '');
  const value = match ? blobs?.[Number(match[1])] : png;
  if (!value || value.length > 14 * 1024 * 1024)
    throw new AutomationFailure('CDR_BITMAP_UNAVAILABLE', 'Изображение отсутствует или слишком велико.');
  const jpeg = value.startsWith('jpg:');
  const bytes = Buffer.from(jpeg ? value.slice(4) : value, 'base64');
  const header = Buffer.from(jpeg ? 'ffd8ff' : '89504e470d0a1a0a', 'hex');
  if (bytes.length > 10 * 1024 * 1024 || !bytes.subarray(0, header.length).equals(header))
    throw new AutomationFailure('CDR_BITMAP_INVALID', 'Нужен встроенный PNG или JPEG размером до 10 МиБ.');
  return { bytes, extension: jpeg ? 'jpg' : 'png' };
}

function prefix(text: string, limit: number) {
  const end = text.charCodeAt(limit - 1);
  return text.slice(0, end >= 0xd800 && end <= 0xdbff ? limit - 1 : limit);
}

function textView(spans: z.output<typeof span>[], detail: Selection['detail']) {
  const text = spans.map(item => item.text).join('');
  if (detail === 'objects') return { text: prefix(text, 2048), text_truncated: text.length > 2048 };
  const fragments = [];
  let remaining = 4096;
  for (const run of spans) {
    if (remaining === 0 || fragments.length === 64) break;
    const part = prefix(run.text, remaining);
    fragments.push({ ...run, text: part });
    remaining -= part.length;
    if (part.length < run.text.length) break;
  }
  return { spans: fragments, text_truncated: text.length > 4096 || fragments.length < spans.length };
}

// TraceDraw IDs have a different lifetime and namespace from VGCore StaticID.
// Assign references before filtering so a second query can select the same bitmap.
export function projectCdr(input: unknown, args: Selection) {
  const doc = document.parse(input);
  if (args.page_index && args.page_index > doc.pages.length)
    throw new AutomationFailure('CDR_PAGE_NOT_FOUND', 'Указанной страницы нет в файле.');
  const counts = new Map<string, number>();
  const items: object[] = [];
  const versions = !args.page_index && !args.query && !args.layer_name && !args.object_type && !args.bitmap_ref
    ? new VersionCheck() : undefined;
  const pending: object[] = [];
  const query = args.query?.toLowerCase();
  let visited = 0, matched = 0, itemBytes = 0;
  let image: ReturnType<typeof bitmap> | undefined;
  function visit(raw: unknown, owner: z.output<typeof layer>, page: number | null,
    visible: boolean, locked: boolean, parent: string | null, depth: number, matrix: Matrix): Box | undefined {
    if (++visited > 100000 || depth > 64)
      throw new AutomationFailure('CDR_TOO_COMPLEX', 'Превышен предел 100 000 объектов или 64 уровней вложенности.');
    const ref = 'td:' + visited;
    const object = shape.parse(raw);
    const kind = object.kind;
    const shown = visible && object.visible;
    const world = compose(matrix, object.transform);
    const path = kind.type === 'path' ? pathView(kind.path, kind.closed, world) : undefined;
    let bounds = path?.bounds_mm ?? (kind.rect ? rectBounds(kind.rect, world, kind.type === 'ellipse') : undefined);
    let row: { bounds_mm: Box | undefined } | undefined;
    if (bounds && !Object.values(bounds).every(Number.isFinite)) bounds = undefined;
    if (shown && page !== null) versions?.add({ layer: owner.name, type: kind.type, bounds,
      png: kind.png, closed: kind.closed, printable: owner.printable, matrix: world });
    const matches = (shown || args.include_hidden)
      && (!args.page_index || page === args.page_index)
      && (!args.layer_name || owner.name === args.layer_name)
      && (!args.object_type || kind.type === args.object_type)
      && (!query || kind.spans?.map(run => run.text).join('').toLowerCase().includes(query));
    if (matches) {
      counts.set(kind.type, (counts.get(kind.type) ?? 0) + 1);
      if (ref === args.bitmap_ref && kind.type === 'bitmap') image = bitmap(kind.png, doc.blobs);
      matched++;
      if (args.detail !== 'summary' && matched > args.offset && pending.length < args.limit) {
        const entry = {
          ref, parent, page_index: page, layer: prefix(owner.name, 256), type: kind.type,
          name: object.name ? prefix(object.name, 256) : undefined, visible: shown, printable: owner.printable,
          locked: locked || object.locked, transform: object.transform, local_rect_mm: kind.rect,
          fill: object.fill, stroke: object.stroke,
          ...path,
          bounds_mm: bounds,
          ...(kind.type === 'bitmap' ? { width_px: kind.width_px, height_px: kind.height_px } : {}),
          ...(kind.type === 'text' ? { local_origin_mm: kind.origin, align: kind.align,
            ...textView(kind.spans ?? [], args.detail) } : {}),
        };
        pending.push(entry);
        row = entry;
      }
    }
    const child = (item: unknown) => visit(item, owner, page, shown, locked || object.locked, ref, depth + 1, world);
    if (kind.type === 'group') {
      let complete = true;
      for (const item of kind.children ?? []) {
        const box = child(item);
        if (box) bounds = union(bounds, box);
        else complete = false;
      }
      if (!complete) bounds = undefined;
    }
    if (kind.type === 'clipframe') {
      bounds = child(kind.frame);
      kind.contents?.forEach(child);
    }
    if (row) row.bounds_mm = bounds;
    return shown ? bounds : undefined;
  }
  function walk(layers: z.output<typeof layer>[], index: number | null) {
    for (const owner of layers)
      for (const item of owner.shapes) visit(item, owner, index, owner.visible, owner.locked, null, 0, identity);
    if (index !== null) versions?.finishPage(index, doc.blobs?.length ?? 0);
  }
  walk(doc.master, null);
  doc.pages.forEach((page, index) => walk(page.layers, index + 1));
  // Parents precede children in the response. Apply the byte budget only
  // after the children's geometry has been folded into each container.
  for (const row of pending) {
    const size = Buffer.byteLength(JSON.stringify(row));
    if (size > 96 * 1024 && !items.length)
      throw new AutomationFailure('CDR_OBJECT_LIMIT', 'Описание объекта слишком велико. Запросите detail=objects.');
    if (itemBytes + size > 96 * 1024) break;
    items.push(row);
    itemBytes += size;
  }
  if (args.bitmap_ref && !image)
    throw new AutomationFailure('CDR_BITMAP_NOT_FOUND', 'В выборке нет изображения с этой ссылкой.');
  const pages = args.page_index ? [doc.pages[args.page_index - 1]!] : doc.pages.slice(0, 100);
  const next = args.offset + items.length;
  const result = {
    total_pages: doc.pages.length,
    pages_truncated: !args.page_index && doc.pages.length > pages.length,
    version_candidates: versions?.candidates(),
    pages: pages.map((p, index) => ({
      page_index: args.page_index ?? index + 1, width_mm: p.size.width, height_mm: p.size.height, layers: p.layers.length,
      name: p.name ? prefix(p.name, 256) : null, name_truncated: (p.name?.length ?? 0) > 256,
    })),
    visited, matched, counts: Object.fromEntries(counts), items,
    next_offset: args.detail !== 'summary' && next < matched ? next : null,
  };
  return { result, image };
}
