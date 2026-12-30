import { basename } from 'node:path';
import * as z from 'zod';
import { estimate, materialKey } from './estimate.mjs';
import { currencies, defaultCurrency } from './currency.mjs';

const text = z.string().min(1).max(2000).regex(/\S/);
const positive = z.number().positive();
const count = z.int().positive();
const cut = z.enum(['да', 'нет']);
const status = z.enum(['Рассчитано', 'Проверить', 'Невыясненное']);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const page = z.object({
  page_index: count, name: text.nullish(), width_mm: positive, height_mm: positive,
  name_truncated: z.boolean().optional(), layers: z.int().nonnegative().optional(),
});
const version = z.strictObject({
  source_page: count, print_page: count, contour_count: count,
  same_bitmap: z.boolean(), max_deviation_mm: z.number().nonnegative(),
});
const product = z.strictObject({ id: text, width: positive, height: positive, placed: count });
const layout = z.strictObject({
  preparedPage: z.boolean(), sharedMarks: z.boolean().optional(), sharedFrame: z.boolean().optional(),
  regular: z.boolean().optional(), jointPrint: z.boolean().optional(), independent: z.boolean().optional(),
});
const work = z.strictObject({
  kind: z.enum(['блок', 'наклейка', 'изделие']), width: positive, height: positive,
  id: text.optional(), part: text.optional(), placed: count.optional(), quantity: count.nullish(),
  material: text.nullish(), cut: cut.nullish(), layout: layout.optional(), products: z.array(product).optional(),
});
const item = work.extend({
  id: text, page: count, method: text, evidence: text, rules: z.array(z.int().min(1).max(12)).min(1),
  refs: z.array(text).default([]), quantity_source: text.nullish(), review: text.nullish(),
  bounds_mm: z.strictObject({ x0: z.number(), y0: z.number(), x1: z.number(), y1: z.number() }).optional(),
});
const exclusion = z.strictObject({ page: count, object_ref: text, reason: text, counted_in_item: text.optional() });
const history = z.strictObject({ at: text, action: text });
const override = z.strictObject({
  item_id: text, source: z.literal('user'), note: text, quantity: count.optional(),
  material: text.optional(), cut: cut.optional(), resolve_review: z.boolean().optional(),
});
const file = z.strictObject({
  path: text, sha256: hash, pages: z.array(page).min(1), items: z.array(item).min(1),
  excluded_objects: z.array(exclusion).default([]), versions: z.array(version).default([]),
  questions: z.array(text).default([]), warnings: z.array(text).default([]),
  history: z.array(history).default([]), manual_overrides: z.array(override).default([]),
  assignment: z.array(work).optional(), compositionConfirmed: z.boolean().optional(),
  analysis_jobs: z.array(text).default([]),
});
const tariff = z.strictObject({ material: text, cut, rate: z.number().nonnegative() });
const currency = z.enum(currencies.map(({code})=>code));
export const manifest = z.strictObject({
  orders: z.array(z.strictObject({ name: text, customer: text, files: z.array(file).min(1) })).min(1),
  prices: z.array(tariff).default([]),
  currency: currency.optional(),
});

const units = z.strictObject({ length: z.literal('mm'), area: z.literal('m2'), currency });
const totals = z.strictObject({
  file_area: positive, preliminary_area: positive, unresolved_area: z.number().nonnegative(),
  confirmed_order_area: positive.nullable(), price: z.number().nonnegative().nullable(),
});
const common = {
  schema_version: z.literal('1.0'), rules_version: z.literal('1.0'), generated_at: text,
  units, status, totals, questions: z.array(text),
};
const paths = { cdr: text, json: text };
const difference = z.object({ base: z.number(), delta: z.number(), percent: z.number().nullable() });
const part = difference.extend({
  area: z.number(), part: text.optional(), material: text.optional(), cut: cut.optional(),
  stickers: count.optional(), expectedStickers: count.optional(),
});
const comparison = difference.extend({ parts: z.array(part), reasons: z.array(text), action: text });
const calculated = item.extend({
  preview_png: text.optional(),
  material: text.nullable(), cut: cut.nullable(), placed: count, quantity: count.nullable(),
  quantity_source: text.nullable(), assumed_quantity: count.nullable(), allowance_mm: z.number().nonnegative(),
  file_area: positive, area: positive, products_area: positive.nullable(), print_area: positive.nullable(),
  rate: z.number().nonnegative().nullable(), price: z.number().nonnegative().nullable(),
  formula: text, status, review: text.nullable(),
});
export const fileReport = z.strictObject({
  ...common, type: z.literal('cdr'), order: z.strictObject({ customer: text, name: text }),
  source: z.strictObject({ original_name: text, path: text, sha256: hash }),
  copy: z.strictObject(paths), pages: z.array(page), items: z.array(calculated),
  excluded_objects: z.array(exclusion), versions: z.array(version), comparison: comparison.nullable(),
  assignment: z.array(work).optional(), compositionConfirmed: z.boolean().optional(),
  warnings: z.array(text), analysis_jobs: z.array(text), manual_overrides: z.array(override), history: z.array(history),
});
export const orderReport = z.strictObject({
  ...common, type: z.literal('order'), customer: text, name: text,
  files: z.array(z.strictObject({ ...paths, original_name: text, sha256: hash, status, totals })),
  groups: z.array(z.strictObject({ material: text.nullable(), cut: cut.nullable(), area: positive })),
});
export const schema = () => z.toJSONSchema(z.union([fileReport, orderReport]), { reused: 'ref' });

export const sum = (rows, key) => rows.reduce((a, r) => a + r[key], 0);
export const keyFor = r => JSON.stringify([materialKey(r.material), r.cut]);
const unique = list => [...new Set(list)];
const worst = rows => status.options.findLast(s => rows.some(r => r.status === s));
const normalize = r => ({ ...r, quantity: r.quantity ?? undefined, cut: r.cut ?? undefined, material: r.material ?? undefined });
const amount = rows => rows.some(r => r.price == null) ? null : sum(rows, 'price');

export function calculateFile(input, order, rates, generated_at, currency = defaultCurrency) {
  const f = structuredClone(input);
  const known = new Set(f.items.map(i => i.id));
  const indices = new Set(f.pages.map(p => p.page_index));
  if (known.size !== f.items.length || f.pages.some((p, i) => p.page_index !== i + 1) ||
      [...f.items, ...f.excluded_objects].some(r => !indices.has(r.page)) ||
      f.excluded_objects.some(r => r.counted_in_item && !known.has(r.counted_in_item)) ||
      f.versions.some(v => !indices.has(v.print_page) || !indices.has(v.source_page) || v.source_page === v.print_page))
    throw Error('Проверьте номера страниц и ссылки на позиции.');
  for (const edit of f.manual_overrides) {
    const row = f.items.find(r => r.id === edit.item_id);
    if (!row) throw Error('Поправка ссылается на отсутствующую позицию.');
    for (const key of ['quantity', 'material', 'cut']) if (edit[key] != null) row[key] = edit[key];
    if (edit.quantity) row.quantity_source = edit.note;
    if (edit.resolve_review) row.review = null;
  }
  const questions = [...f.questions];
  const result = estimate({ items: f.items.map(normalize), assignment: f.assignment?.map(normalize),
    compositionConfirmed: f.compositionConfirmed });
  const uncertain = result.comparison && result.comparison.action !== 'Принять раскладки';
  if (uncertain) questions.push(...result.comparison.reasons, 'Проверьте соответствие задания и печатной версии.');
  const items = result.rows.map((r, i) => {
    const src = f.items[i];
    if (r.quantityAssumed) questions.push('Подтвердите тираж. Пока учтён один размещённый комплект.');
    if (!r.material) questions.push('Уточните материал.');
    if (!r.cut) questions.push('Уточните необходимость резки.');
    if (src.review) questions.push(src.review);
    const state = src.review || result.comparison?.action === 'Невыясненное' ? 'Невыясненное' : f.questions.length || uncertain || r.quantityAssumed ||
      !r.material || !r.cut ? 'Проверить' : 'Рассчитано';
    const rate = state === 'Рассчитано' ? rates.get(keyFor(r)) ?? null : null;
    return { ...src, material: r.material ?? null, cut: r.cut ?? null, placed: r.placed,
      review: src.review ?? null, status: state, quantity: src.quantity ?? null,
      assumed_quantity: r.quantityAssumed ? r.quantity : null, quantity_source: src.quantity_source ?? null,
      allowance_mm: r.extra, file_area: r.raw, area: r.area, products_area: r.productsArea ?? null,
      print_area: r.printArea ?? null, rate, price: rate === null ? null : rate * r.area,
      formula: `(${r.width} + ${r.extra}) × (${r.height} + ${r.extra}) × ${r.quantity} / 1000000` };
  });
  const state = worst(items);
  return { type: 'cdr', schema_version: '1.0', rules_version: '1.0', generated_at,
    units: { length: 'mm', area: 'm2', currency }, order, status: state,
    source: { original_name: basename(f.path), path: f.path, sha256: f.sha256 },
    pages: f.pages, items, versions: f.versions, comparison: result.comparison ?? null,
    assignment: f.assignment, compositionConfirmed: f.compositionConfirmed,
    warnings: f.warnings, analysis_jobs: f.analysis_jobs, excluded_objects: f.excluded_objects,
    questions: unique(questions), manual_overrides: f.manual_overrides,
    history: [...f.history, { at: generated_at, action: 'Площадь рассчитана по снимку CDR' }],
    totals: { file_area: result.file, preliminary_area: result.order,
      unresolved_area: sum(items.filter(r => r.status === 'Невыясненное'), 'area'),
      confirmed_order_area: state === 'Рассчитано' ? result.order : null, price: amount(items) } };
}

export function summarize(files) {
  const first = files[0];
  const groups = new Map();
  for (const row of files.flatMap(f => f.items)) {
    const key = keyFor(row);
    const group = groups.get(key) ?? { material: row.material, cut: row.cut, area: 0 };
    group.area += row.area;
    groups.set(key, group);
  }
  const totals = files.map(f => f.totals);
  const state = worst(files);
  return orderReport.parse({ type: 'order', schema_version: first.schema_version, rules_version: first.rules_version,
    generated_at: first.generated_at, units: first.units, ...first.order, status: state,
    files: files.map(f => ({ ...f.copy, original_name: f.source.original_name, sha256: f.source.sha256,
      status: f.status, totals: f.totals })), groups: [...groups.values()],
    questions: unique(files.flatMap(f => f.questions)),
    totals: { file_area: sum(totals, 'file_area'), preliminary_area: sum(totals, 'preliminary_area'),
      unresolved_area: sum(totals, 'unresolved_area'),
      confirmed_order_area: state === 'Рассчитано' ? sum(totals, 'confirmed_order_area') : null, price: amount(totals) } });
}
