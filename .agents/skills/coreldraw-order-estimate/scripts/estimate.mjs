import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const positive = n => Number.isFinite(n) && n > 0;
const count = n => Number.isSafeInteger(n) && n > 0;

function calculate(items) {
  if (!Array.isArray(items) || !items.length) throw Error('Нет расчётных позиций');
  const groups = new Map();
  let file = 0, order = 0;
  const rows = items.map((item, index) => {
    const { kind, width, height, placed = 1, quantity = placed, material, cut } = item;
    if (!['изделие', 'наклейка', 'блок'].includes(kind) ||
        !positive(width) || !positive(height) || !count(placed) || !count(quantity) ||
        quantity < placed || (material !== undefined && (typeof material !== 'string' || !material.trim())) ||
        ![undefined, 'да', 'нет'].includes(cut) || (kind === 'наклейка' && cut !== 'да')) {
      throw Error('Проверьте параметры позиции ' + (index + 1));
    }
    const extra = kind === 'наклейка' ? 5 : 0;
    const raw = width * height * placed / 1e6;
    const area = (width + extra) * (height + extra) * quantity / 1e6;
    file += raw;
    order += area;
    if (!positive(file) || !positive(order)) throw Error('Площадь вне диапазона');
    const key = JSON.stringify([material, cut]);
    const group = groups.get(key) ?? { material, cut, area: 0 };
    group.area += area;
    groups.set(key, group);
    return { position: index + 1, kind, placed, quantity, width, height, extra, raw, area };
  });
  return { file, order, rows, groups: [...groups.values()] };
}

export function estimate({ items, assignment }) {
  const result = calculate(items);
  if (assignment !== undefined) {
    const base = calculate(assignment).order;
    const delta = Math.abs(result.order - base);
    const percent = delta / base * 100;
    // Допуск только на погрешность двоичной арифметики в граничных точках.
    const action = percent > 15 + 1e-10 ? 'Невыясненное'
      : percent > 10 + 1e-10 ? 'Перепроверить' : 'Принять раскладки';
    result.comparison = { base, delta, percent, action };
  }
  result.provisional = result.groups.some(g => !g.material || !g.cut)
    || (result.comparison !== undefined && result.comparison.action !== 'Принять раскладки');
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
