import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import { createGzip } from 'node:zlib';
import { readModel } from '../dist/cdr-analysis.js';
import { projectCdr } from '../dist/cdr-view.js';
import { analyzeCdrSchema } from '../dist/tools.js';

const shape = (kind, transform = [1, 0, 0, 1, 0, 0]) =>
  ({ kind, transform, visible: true, locked: false, fill: { fill: 'none' }, stroke: null });
const layer = (name, shapes) => ({ name, shapes, visible: true, printable: name !== 'CutContour', locked: false });
const page = (...layers) => ({ layers, size: { width: 450, height: 500 } });
const doc = pages => ({ format_version: 2, master: [], pages, blobs: ['first', 'second'] });
const args = options => analyzeCdrSchema.parse({ path: 'C:\\work\\test.cdr', detail: 'objects', ...options });
const view = (pages, options) => projectCdr(doc(pages), args(options)).result;
const rect = { x0: 0, y0: 0, x1: 450, y1: 908 };
const bitmap = (x, y, png = 'blob:0') => shape({ type: 'bitmap', rect, png }, [1, 0, 0, 1, x, y]);
const path = (commands, transform) => shape({ type: 'path', path: commands, closed: true }, transform);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, a + ' ≠ ' + b);

test('ограничение размера применяется раздельно к ресурсам и геометрии, индексы сохраняются', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'corelmcp-model-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const chunk = Buffer.alloc(1024 * 1024, 65);
  const file = join(dir, 'model.tdraw');
  const start = JSON.stringify(doc([page(layer('Печать', [bitmap(0, 0), bitmap(0, 0, 'blob:1')]))]))
    .split('"first"')[0] + '"';
  const end = '","iVBORw0KGgo="]}';
  await pipeline([start, ...Array(65).fill(chunk), end], createGzip({ level: 1 }), createWriteStream(file));
  const summary = await readModel(dir);
  assert.equal(summary.bytes, Buffer.byteLength(start + end) + 65 * chunk.length);
  assert.deepEqual(summary.data.blobs, ['', '']);
  const model = await readModel(dir, true);
  const select = bitmap_ref => projectCdr(model.data, args({ bitmap_ref, source_sha256: 'a'.repeat(64) }));
  assert.throws(() => select('td:1'), { code: 'CDR_BITMAP_UNAVAILABLE' });
  assert.equal(select('td:2').image.extension, 'png');
  await pipeline(['{"title":"', ...Array(65).fill(chunk), '"}'], createGzip({ level: 1 }), createWriteStream(file));
  await assert.rejects(readModel(dir), { code: 'CDR_MODEL_LIMIT' });
  await writeFile(file, Buffer.from([31, 139, 0]));
  await assert.rejects(readModel(dir), { code: 'CDR_MODEL_INVALID' });
});

test('порядок страниц сохраняется при пропусках, повторах имён и после сотой страницы', () => {
  const pages = Array.from({ length: 101 }, () => page());
  pages[1].name = pages[2].name = 'Страница 1';
  pages[100].name = 'Тираж 700 шт';
  const result = view(pages, { detail: 'summary' });
  assert.equal(result.total_pages, 101);
  assert.equal(result.pages_truncated, true);
  assert.equal(result.pages.length, 100);
  assert.deepEqual(result.pages.slice(0, 3).map(p => [p.page_index, p.name]),
    [[1, null], [2, 'Страница 1'], [3, 'Страница 1']]);
  const last = view(pages, { page_index: 101 });
  assert.equal(last.pages[0].name, 'Тираж 700 шт');
  assert.equal(last.pages[0].page_index, 101);
  assert.equal(last.pages_truncated, false);
});

test('кубическая кривая, поворот родителя и PowerClip дают границу рисунка без скрытого растра', () => {
  const frame = path([{ MoveTo: { x: 0, y: 0 } },
    { CurveTo: [{ x: 0, y: 100 }, { x: 200, y: 100 }, { x: 200, y: 0 }] }, 'ClosePath']);
  const clip = shape({ type: 'clipframe', frame, contents: [bitmap(-10, -20)] }, [2, 0, 0, 1, 5, 6]);
  const group = shape({ type: 'group', children: [clip] }, [0, 1, -1, 0, 100, 8]);
  const pages = [page(layer('Печать', [group]))];
  const bounds = { x0: 19, y0: 13, x1: 94, y1: 413 };
  const { items } = view(pages);
  assert.equal(items[2].control_bounds_mm.y1, 100);
  for (const row of items.slice(0, 3)) assert.deepEqual(row.bounds_mm, bounds);
  assert.deepEqual(view(pages, { limit: 1 }).items[0].bounds_mm, bounds);
  assert.deepEqual(view(pages, { object_type: 'path' }).items[0].bounds_mm, bounds);
  assert.ok(items[3].bounds_mm.x0 < 0);
});

test('экстремумы после сдвига осей, несколько подмаршрутов и неизвестная команда', () => {
  const q = path([{ MoveTo: { x: 0, y: 0 } }, { QuadTo: [{ x: 1, y: 2 }, { x: 2, y: 0 }] },
    'ClosePath', { MoveTo: { x: -1, y: 0 } }, { LineTo: { x: 0, y: 0 } }], [1, 0, 1, 1, 0, 0]);
  const cubic = path([{ MoveTo: { x: 0, y: 0 } },
    { CurveTo: [{ x: 0, y: 1 }, { x: 0, y: -1 }, { x: 0, y: 0 }] }]);
  const bad = path([{ MoveTo: { x: 1, y: 1 } }, { Arc: [] }]);
  const { items } = view([page(layer('Кривые', [q, cubic, bad]))]);
  assert.deepEqual(items[0].bounds_mm, { x0: -1, y0: 0, x1: 2.25, y1: 1 });
  near(items[1].bounds_mm.y1, Math.sqrt(3) / 6);
  near(items[1].bounds_mm.y0, -Math.sqrt(3) / 6);
  assert.equal(items[2].bounds_mm, undefined);
});

const outline = x => path([{ MoveTo: { x, y: 2 } }, { LineTo: { x: x + 5, y: 12 } },
  { LineTo: { x, y: 12 } }, 'ClosePath']);
const source = page(layer('Макет', [bitmap(0, 0), shape({ type: 'group',
  children: Array.from({ length: 9 }, (_, i) => outline(10 * i)) })]));
const production = () => page(layer('Print Data', [bitmap(19, 435)]),
  layer('Marks', [shape({ type: 'rect', rect: { x0: 5, x1: 8, y0: 2, y1: 5 } })]),
  layer('CutContour', Array.from({ length: 9 }, (_, i) => ({
    ...outline(10 * i), transform: [1, 0, 0, 1, 19.01, 435],
  })).reverse()));

test('общий ресурс и девять смещённых контуров на непечатаемом слое связывают версии', () => {
  const pages = [production(), source];
  const summary = view(pages, { detail: 'summary' });
  assert.equal(summary.version_candidates.length, 1);
  const match = summary.version_candidates[0];
  assert.deepEqual([match.source_page, match.print_page, match.contour_count], [2, 1, 9]);
  near(match.max_deviation_mm, 0.01);
  assert.equal(view(pages, { page_index: 1 }).version_candidates, undefined);
  assert.equal(view(pages, { limit: 1 }).matched, 22);
});

test('одинаковых площадей, имён слоёв или числа контуров недостаточно для связи версий', () => {
  for (const change of [
    p => { p.layers[0].shapes[0].kind.png = 'blob:1'; },
    p => { p.layers[0].shapes[0].transform = [-1, 0, 0, 1, 469, 435]; },
    p => { p.layers[2].shapes[0].transform[4] += 0.11; },
    p => { p.layers[2].shapes.pop(); },
    p => { p.layers[2].shapes[1] = p.layers[2].shapes[0]; },
    p => { p.layers[2].shapes[1].kind.closed = false; },
    p => { p.layers[1].shapes = []; },
  ]) {
    const print = production();
    change(print);
    assert.deepEqual(view([source, print]).version_candidates, []);
  }
  assert.deepEqual(view([source, production(), production()]).version_candidates, []);
});
