import assert from 'node:assert/strict';
import test from 'node:test';
import { projectCdr } from '../dist/cdr-view.js';
import { toolDefinitions, analyzeCdrSchema } from '../dist/tools.js';

const path = 'C:\\Работа с текстом\\образец.cdr';
const hash = 'a'.repeat(64);
const shape = kind => ({
  kind, visible: true, locked: false, transform: [1, 0, 0, 1, 0, 0], fill: { fill: 'none' }, stroke: null,
});
const span = text => ({ text, bold: false, italic: false, font_family: 'Arial', size_pt: 12 });
const label = shape({ type: 'text', spans: [span('КОФЕ '), { ...span('200 г'), bold: true }] });
const image = shape({ type: 'bitmap', png: 'blob:0', width_px: 1, height_px: 1 });
const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/vYEAAAAASUVORK5CYII=';
const layer = { name: 'Печать', visible: true, printable: true, locked: false, shapes: [
  shape({ type: 'group', children: [label, image] }), { ...label, visible: false },
] };
const page = { size: { width: 90, height: 30.6 }, layers: [layer] };
const doc = { format_version: 2, master: [], pages: [page, page], blobs: [picture, 'PRIVATE_FONT'] };
const view = options => projectCdr(doc, analyzeCdrSchema.parse({ path, ...options }));

test('summary excludes content; filtering spans across runs keeps references and pagination stable', () => {
  const summary = view({});
  assert.deepEqual(summary.result.counts, { group: 2, text: 2, bitmap: 2 });
  assert.doesNotMatch(JSON.stringify(summary), /КОФЕ|iVBOR|PRIVATE_FONT/);
  const filter = { detail: 'spans', layer_name: 'Печать', query: 'фе 2', limit: 1 };
  const first = view(filter).result;
  assert.equal(first.next_offset, 1);
  assert.equal(first.items[0].ref, 'td:2');
  assert.equal(first.items[0].parent, 'td:1');
  assert.equal(first.items[0].spans[1].bold, true);
  assert(!('static_id' in first.items[0]));
  const next = view({ ...filter, offset: first.next_offset }).result;
  assert.equal(next.next_offset, null);
  assert.equal(next.items[0].page_index, 2);
  assert.equal(view({ ...filter, page_index: 2 }).result.items[0].ref, next.items[0].ref);
  assert.equal(view({ ...filter, include_hidden: true }).result.matched, 4);
  assert.throws(() => view({ page_index: 3 }), { code: 'CDR_PAGE_NOT_FOUND' });
});

test('embedded bitmap extraction requires explicit snapshot and matching object', () => {
  const objects = view({ detail: 'objects', object_type: 'bitmap', page_index: 1 });
  assert.equal(objects.image, undefined);
  assert.doesNotMatch(JSON.stringify(objects.result), /iVBOR|PRIVATE_FONT/);
  const bitmap_ref = objects.result.items[0].ref;
  assert.throws(() => view({ bitmap_ref }));
  const selected = view({ bitmap_ref, source_sha256: hash });
  assert.equal(selected.image.bytes.toString('base64'), picture);
  assert.throws(() => view({ bitmap_ref, source_sha256: hash, page_index: 2 }), { code: 'CDR_BITMAP_NOT_FOUND' });
});

test('no path switches, network shares, scripts, ambiguous opening mode or access to non-CDR files', () => {
  for (const value of ['C:\\a.svg', '\\\\server\\a.cdr', 'a.cdr', 'C:\\source.cdr:extra.cdr'])
    assert.equal(analyzeCdrSchema.safeParse({ path: value }).success, false);
  assert.equal(analyzeCdrSchema.safeParse({ path, script: 'edit' }).success, false);
  const open = toolDefinitions.corel_open_document.schema;
  const args = { request_id: 'test', path };
  const copy_to = 'C:\\output.cdr';
  assert(open.safeParse(args).success);
  assert(open.safeParse({ ...args, copy_to, source_sha256: hash }).success);
  assert(!open.safeParse({ ...args, copy_to }).success);
  assert(!open.safeParse({ ...args, source_sha256: hash }).success);
});

test('oversized views stop on complete objects and expose the continuation offset', () => {
  const long = shape({ type: 'text', spans: [span('А'.repeat(10000))] });
  const page = { size: { width: 1, height: 1 }, layers: [{ ...layer, shapes: Array(90).fill(long) }] };
  const { result } = projectCdr({ ...doc, pages: [page] }, analyzeCdrSchema.parse({ path, detail: 'spans', limit: 100 }));
  assert(result.next_offset > 0 && result.next_offset < 90);
  assert.equal(result.next_offset, result.items.length);
  assert(result.items.every(row => row.text_truncated));
});

test('locked clipped paths preserve local control bounds without transmitting the entire curve', () => {
  const frame = shape({ type: 'path', closed: true, path: [
    { MoveTo: { x: 0, y: -3 } }, { CurveTo: [{ x: -1, y: 1 }, { x: 8, y: 7 }, { x: 5, y: 4 }] }, 'ClosePath',
  ] });
  const clip = { ...shape({ type: 'clipframe', frame, contents: [label] }), locked: true };
  const model = { ...doc, pages: [{ ...page, layers: [{ ...layer, shapes: [clip] }] }] };
  const { result } = projectCdr(model, analyzeCdrSchema.parse({ path, detail: 'objects' }));
  assert.deepEqual(result.items[1].control_bounds_mm, { x0: -1, y0: -3, x1: 8, y1: 7 });
  assert.equal(result.items[1].closed, true);
  assert.equal(result.items[2].locked, true);
  assert.doesNotMatch(JSON.stringify(result), /CurveTo/);
});

test('a truncated run ends at a Unicode boundary and cannot splice later text into the prefix', () => {
  const long = shape({ type: 'text', spans: [span('x'.repeat(4095) + '😀'), span('z')] });
  const model = { ...doc, pages: [{ ...page, layers: [{ ...layer, shapes: [long] }] }] };
  const { result } = projectCdr(model, analyzeCdrSchema.parse({ path, detail: 'spans' }));
  assert.equal(result.items[0].spans.length, 1);
  assert.equal(result.items[0].spans[0].text, 'x'.repeat(4095));
  assert(result.items[0].text_truncated);
});
