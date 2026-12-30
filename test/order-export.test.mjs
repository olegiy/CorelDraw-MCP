import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { digest, exportOrders, hasRuntime, runtime } from '../.agents/skills/coreldraw-order-estimate/scripts/export.mjs';
import { calculateFile, keyFor, manifest, fileReport, summarize, orderReport } from '../.agents/skills/coreldraw-order-estimate/scripts/report-model.mjs';
import { orderHtml } from '../.agents/skills/coreldraw-order-estimate/scripts/report-html.mjs';

const order = { name: 'Заказ', customer: 'Заказчик' };
const page = { page_index: 1, width_mm: 400, height_mm: 500 };
const item = { id: 'a', page: 1, kind: 'изделие', width: 400, height: 500, material: 'Плёнка',
  cut: 'нет', quantity: 1, method: 'Рамка', rules: [3], evidence: 'По рамке' };
const input = { path: 'размер.cdr', sha256: 'a'.repeat(64), pages: [page], items: [item] };
const batch = files => ({ orders: [{ ...order, files }] });
function report(changes, rate = 200) {
  const f = manifest.parse(batch([{ ...input, ...changes }])).orders[0].files[0];
  return fileReport.parse({ ...calculateFile(f, order, new Map([[keyFor(item),rate]]), '2026-01-02T00:00:00Z'),
    copy: { cdr: 'размер.cdr', json: 'размер.json' } });
}

test('Неизвестный тираж не превращается в подтверждённый тираж или цену', () => {
  const f = report({ items: [{ ...item, placed: 3, quantity: null }] });
  assert.equal(f.items[0].quantity, null);
  assert.equal(f.items[0].assumed_quantity, 3);
  assert.equal(f.totals.preliminary_area, 0.6);
  assert.equal(f.totals.confirmed_order_area, null);
  assert.equal(f.totals.price, null);
  const html = orderHtml(summarize([f]), [f]);
  assert.match(html, /Тираж не подтверждён/);
  assert.doesNotMatch(html, /за весь тираж/);
});

test('Спорные позиции входят в оценку один раз, заказ с частичной ценой не имеет итога в рублях', () => {
  const file = report({ items: [item, { ...item, id: 'b', review: 'Нужна ли копия?' }] });
  assert.equal(file.items[0].price, 40);
  assert.equal(file.items[1].price, null);
  const result = summarize([file]);
  assert.equal(result.groups[0].area, 0.4);
  assert.equal(result.totals.preliminary_area, 0.4);
  assert.equal(result.totals.unresolved_area, 0.2);
  assert.equal(result.totals.price, null);
  assert.equal(result.status, 'Невыясненное');
});

test('Наклейки внутри блока не прибавляются к печати и не получают второй припуск', () => {
  const row = { ...item, kind: 'блок', quantity: 3, layout: { preparedPage: true, regular: true },
    products: [{ id: 'b', width: 100, height: 100, placed: 10 }] };
  const f = report({ items: [row] });
  assert.equal(f.items[0].products_area, 0.1);
  assert.equal(f.items[0].print_area, 0.2);
  assert.equal(f.totals.confirmed_order_area, 0.6);
  assert.equal(f.totals.price, 120);
  assert.throws(() => report({ items: [row, { ...item, id: 'b' }] }), /уникальный/);
});

test('Подтверждённая поправка сохраняется, ставка ноль отличается от неизвестной', () => {
  const edit = { item_id: 'a', source: 'user', note: 'Два экземпляра', quantity: 2, resolve_review: true };
  const src = { items: [{ ...item, review: 'Проверить тираж' }], manual_overrides: [edit] };
  const f = report(src, 0);
  assert.equal(f.totals.price, 0);
  assert.equal(f.totals.confirmed_order_area, 0.4);
  assert.equal(f.items[0].quantity_source, edit.note);
  assert.deepEqual(f.manual_overrides, [edit]);
  assert.equal(report(src, null).totals.price, null);
  assert.equal(src.items[0].quantity, 1);
  assert.throws(() => report({ manual_overrides: [{ ...edit, item_id: 'x' }] }), /отсутствующую/);
});

test('Сравнение версий не удваивает заказ, расхождение блокирует цену', () => {
  const assignment = [{ kind: 'изделие', width: 200, height: 500, quantity: 1, material: 'пленка', cut: 'нет' }];
  const f = report({ assignment, compositionConfirmed: true });
  assert.equal(f.comparison.percent, 100);
  assert.equal(f.totals.price, null);
  assert.equal(f.totals.preliminary_area, 0.2);
  assert.equal(f.status, 'Невыясненное');
  assert.equal(f.totals.unresolved_area, 0.2);
});

test('Отклоняет битые ссылки, пустые страницы и неизвестные правила', () => {
  for (const change of [{ pages: [] }, { pages: [page,page] }, { items: [item,item] },
    { items: [{ ...item, rules: [13] }] }, { items: [{ ...item, page: 2 }] },
    { excluded_objects: [{ page: 1, reason: 'Учтено', object_ref: 'td:5', counted_in_item: 'x' }] }])
    assert.throws(() => report(change));
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'corelmcp-orders-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const files = [];
  for (const dir of ['один','два','три','четыре']) {
    await mkdir(join(root,dir));
    const path = join(root,dir,'пример #1.cdr');
    await writeFile(path,dir);
    files.push({ ...input, path, sha256: await digest(path) });
  }
  return { files, dest: join(root,'результат') };
}

test('Останавливается до записи при неверном SHA-256, дубле источника, тарифа или занятом пути', async t => {
  const { files, dest } = await fixture(t);
  const [a,b] = files;
  await assert.rejects(exportOrders(batch([a,{ ...b, sha256: a.sha256 }]),dest), /изменился/);
  await assert.rejects(exportOrders(batch([a,a]),dest), /дважды/);
  const tariff = { material: 'пленка', cut: 'нет', rate: 200 };
  await assert.rejects(exportOrders({ ...batch([a]), prices: [tariff,{ ...tariff, material: ' Плёнка ' }] },dest), /Повтор тарифа/);
  assert(!existsSync(dest));
  await mkdir(dest);
  await assert.rejects(exportOrders(batch([a]),dest), /Замена/);
  assert.deepEqual(await readdir(dest), []);
});

test('Экспорт связывает копии и JSON, защищает HTML, разделяет материалы и сверяет книгу', { skip: !hasRuntime, timeout: 60000 }, async t => {
  const { files, dest } = await fixture(t);
  files[2].items = [{ ...item, material: 'Бумага' }];
  files[3].items = [{ ...item, kind: 'наклейка', cut: 'да', quantity: null }];
  const data = batch(files.slice(0,3));
  data.currency = 'USD';
  data.orders[0].name = '=1+2 " <script>alert(1)</script>';
  data.orders.push({ ...order, files: [files[3]] });
  data.prices = [{ material: 'пленка', cut: 'нет', rate: 200 },{ material: 'Бумага', cut: 'нет', rate: 0 }];
  await exportOrders(data,dest);
  const json = async path => JSON.parse(await readFile(path,'utf8'));
  assert((await json(join(dest,'Схема.json'))).$schema);
  const index = await readFile(join(dest,'index.html'),'utf8');
  assert(!index.includes('<script>'));
  assert(index.includes('&lt;script&gt;'));
  const book = await readFile(join(dest,'Сводный расчёт.xlsx'));
  const zip = await createRequire(join(runtime,'package.json'))('jszip').loadAsync(book);
  const textParts = zip.file(/^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/u);
  const workbookText = (await Promise.all(textParts.map(part=>part.async('string')))).join('');
  assert.match(workbookText, /Ставка, \$\/м²/u);
  assert.doesNotMatch(workbookText, /₽/u);
  const linkedCopies = new Set();
  for (const [sheet,count] of [[1,5],[2,12],[5,3]]) {
    const xml = await zip.file('xl/worksheets/sheet'+sheet+'.xml').async('string');
    const links = [...xml.matchAll(/HYPERLINK\("([^"]+)","(?:[^"]|"")*"\)/g)];
    assert.equal(links.length,count);
    for (const [,path] of links) {
      assert(path.startsWith('.\\') && !path.includes('..') && !path.includes('#'));
      const target = join(dest,...path.split('\\'));
      assert(existsSync(target),target);
      if (target.endsWith('.cdr')) linkedCopies.add(target);
    }
    assert.doesNotMatch(xml, /<[^>]*:f>1\+2/);
  }
  assert.equal(linkedCopies.size,4);
  const dirs = (await readdir(dest,{ withFileTypes: true })).filter(d=>d.isDirectory());
  assert.equal(dirs.length,2);
  for (const dir of dirs) {
    const folder = join(dest,dir.name);
    const result = orderReport.parse(await json(join(folder,'Расчёт.json')));
    assert.equal(result.units.currency,'USD');
    const html = await readFile(join(folder,'Расчёт.html'),'utf8');
    assert(!html.includes('<script>'));
    const multiple = result.files.length === 3;
    if (multiple) assert.match(html,/80,00 \$/u);
    assert.equal(result.totals.price, multiple ? 80 : null);
    assert.equal(new Set(result.files.map(f=>f.cdr)).size,result.files.length);
    for (const row of result.files) {
      assert.equal(row.cdr.includes('/'),multiple);
      assert(linkedCopies.has(join(folder,row.cdr)));
      assert(!row.cdr.includes('#'));
      const local = row.cdr.split('/').map(encodeURIComponent).join('/');
      assert(index.includes(`href="${encodeURIComponent(dir.name)}/${local}"`));
      assert(html.includes(`href="${local}">пример #1.cdr</a>`));
      assert.equal(row.json,row.cdr.replace(/\.cdr$/,'.json'));
      const f = fileReport.parse(await json(join(folder,row.json)));
      assert.equal(f.units.currency,'USD');
      assert.equal(await digest(join(folder,row.cdr)),row.sha256);
      assert.equal(await digest(f.source.path),row.sha256);
      assert.deepEqual(f.totals,row.totals);
      assert(html.includes(row.json.split('/').map(encodeURIComponent).join('/')));
    }
  }
});
