import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const positive = n => Number.isFinite(n) && n > 0;
const count = n => Number.isSafeInteger(n) && n > 0;
const named = s => typeof s === 'string' && s.trim().length > 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const materialKey = s => s?.trim().replace(/\s+/gu, ' ').toLowerCase().replaceAll('ё', 'е');

// Признаки устанавливает агент по CDR. Одна лишь регулярность вне страницы недостаточна.
function blockMethod(layout) {
  const flags = ['preparedPage', 'regular', 'sharedMarks', 'sharedFrame', 'jointPrint', 'independent'];
  if (!record(layout) || typeof layout.preparedPage !== 'boolean' || layout.independent ||
      Object.entries(layout).some(([k, v]) => !flags.includes(k) || typeof v !== 'boolean') ||
      !(layout.jointPrint || layout.sharedMarks || layout.sharedFrame || (layout.preparedPage && layout.regular))) {
    throw Error('Невыясненное: проверьте общую раскладку и пригодность страницы.');
  }
  return layout.preparedPage ? 'страница' : 'общий прямоугольник';
}

function register(ids, id) {
  if (!named(id) || ids.has(id.trim())) throw Error('Укажите уникальный id позиции или серии внутри блока.');
  ids.add(id.trim());
}

function productTotals(products, ids, placed, quantity) {
  if (!Array.isArray(products) || !products.length) throw Error('Нет изделий внутри блока.');
  let sum = 0, units = 0;
  for (const product of products) {
    if (!record(product) || !positive(product.width) || !positive(product.height) || !count(product.placed) ||
        Object.keys(product).some(k => !['id', 'width', 'height', 'placed'].includes(k))) {
      throw Error('Для серии внутри блока нужны только id, width, height и placed.');
    }
    register(ids, product.id);
    sum += product.width * product.height * product.placed / 1e6;
    units += product.placed;
  }
  if (!positive(sum)) throw Error('Площадь изделий вне диапазона');
  // placed и quantity относятся к одинаковым блокам, units — ко всем наклейкам в файле.
  const stickerQuantity = units / placed * quantity;
  if (!count(units) || units % placed !== 0 || !count(stickerQuantity)) {
    throw Error('Проверьте число наклеек в одинаковых блоках.');
  }
  return { productsArea: sum, stickerQuantity };
}

function groupRows(rows, byPart = false) {
  const groups = new Map();
  for (const { material, cut, area, part, stickerQuantity } of rows) {
    const key = JSON.stringify([materialKey(material), cut, byPart ? part : undefined]);
    const group = groups.get(key) ?? { material, cut, area: 0, ...(byPart && { part, stickers: 0 }) };
    if (byPart) {
      // Неполные сведения о составе нельзя выдавать за общее количество наклеек.
      group.stickers = group.stickers === undefined || stickerQuantity === undefined
        ? undefined : group.stickers + stickerQuantity;
    }
    group.area += area;
    groups.set(key, group);
  }
  return groups;
}

function calculate(items) {
  if (!Array.isArray(items) || !items.length) throw Error('Нет расчётных позиций');
  const ids = new Set();
  const hasBlocks = items.some(item => item?.kind === 'блок');
  let file = 0, order = 0;
  const rows = items.map((item, index) => {
    if (!record(item)) throw Error('Проверьте позицию ' + (index + 1));
    const { kind, width, height, placed = 1, quantity = placed, material, cut, id, products, layout, part } = item;
    const block = kind === 'блок';
    if (!['изделие', 'наклейка', 'блок'].includes(kind) ||
        !positive(width) || !positive(height) || !count(placed) || !count(quantity) ||
        quantity < placed || (material !== undefined && !named(material)) || (part !== undefined && !named(part)) ||
        (!block && (products !== undefined || layout !== undefined)) ||
        ![undefined, 'да', 'нет'].includes(cut) || (kind === 'наклейка' && cut !== 'да')) {
      throw Error('Проверьте параметры позиции ' + (index + 1));
    }
    if (id !== undefined || (hasBlocks && !block)) register(ids, id);
    const method = layout === undefined ? undefined : blockMethod(layout);
    const totals = products === undefined ? undefined : productTotals(products, ids, placed, quantity);
    const extra = kind === 'наклейка' ? 5 : 0;
    const raw = width * height * placed / 1e6;
    const area = (width + extra) * (height + extra) * quantity / 1e6;
    file += raw;
    order += area;
    if (!positive(raw) || !positive(area) || !positive(file) || !positive(order)) throw Error('Площадь вне диапазона');
    return { position: index + 1, id, part: part?.trim(), kind, material, cut, placed, quantity,
      quantityAssumed: item.quantity === undefined, width, height, extra, raw, area,
      ...(kind === 'наклейка' && { stickerQuantity: quantity }),
      ...(block && { method, printArea: raw, ...totals }) };
  });
  const provisional = rows.some(row => row.quantityAssumed || !row.material || !row.cut);
  return { file, order, rows, groups: [...groupRows(rows).values()], provisional };
}

function difference(area, base) {
  const delta = Math.abs(area - base);
  return { base, delta, percent: base > 0 ? delta / base * 100 : null };
}

function compare(result, assignment, confirmed) {
  const reasons = [];
  const parts = [];
  const total = difference(result.order, assignment.order);
  if (!confirmed) reasons.push('Не подтверждено соответствие версий и состава заказа.');
  if (!assignment.order) reasons.push('Нулевая база задания.');
  if (result.provisional || assignment.provisional) reasons.push('Уточните материал, резку и тираж обеих версий.');
  for (const rows of [result.rows, assignment.rows]) {
    if (rows.length > 1 && rows.some(row => !row.part)) {
      reasons.push('Для нескольких позиций укажите сопоставимые части заказа (part).');
      break;
    }
  }
  const actual = groupRows(result.rows, true);
  const expected = groupRows(assignment.rows, true);
  for (const key of new Set([...actual.keys(), ...expected.keys()])) {
    const found = actual.get(key);
    const target = expected.get(key);
    const { part, material, cut } = found ?? target;
    const area = found?.area ?? 0;
    parts.push({ part, material, cut, area, ...difference(area, target?.area ?? 0),
      stickers: found?.stickers, expectedStickers: target?.stickers });
  }
  if (parts.some(p => !p.area || !p.base)) reasons.push('Не совпадают части заказа, материал или резка.');
  if (parts.some(p => p.stickers !== undefined && p.expectedStickers !== undefined && p.stickers !== p.expectedStickers)) {
    reasons.push('Количество наклеек с учётом повторов блока расходится с заданием.');
  }
  // Допуск только на погрешность двоичной арифметики в граничных точках.
  const exceeds = limit => [total, ...parts].some(p => p.percent > limit + 1e-10);
  if (exceeds(15)) reasons.push('Расхождение превышает 15 %.');
  const action = reasons.length ? 'Невыясненное' : exceeds(10) ? 'Перепроверить' : 'Принять раскладки';
  return { ...total, parts, reasons, action };
}

export function estimate({ items, assignment, compositionConfirmed }) {
  const result = calculate(items);
  if (assignment !== undefined) {
    const source = Array.isArray(assignment) && !assignment.length
      ? { rows: [], order: 0 } : calculate(assignment);
    result.comparison = compare(result, source, compositionConfirmed === true);
    if (result.comparison.action !== 'Принять раскладки') result.provisional = true;
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const data = readFileSync(process.argv[2] ?? 0, 'utf8').replace(/^\uFEFF/, '');
    console.log(JSON.stringify(estimate(JSON.parse(data)), null, 2));
  } catch (error) {
    console.error(error.constructor === Error && !error.code ? error.message :
      'Не удалось прочитать расчёт. Проверьте путь, формат JSON и параметры позиций.');
    process.exitCode = 1;
  }
}
