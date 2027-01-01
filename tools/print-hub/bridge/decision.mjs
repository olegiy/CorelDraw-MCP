import { z } from 'zod';
import { estimate } from '../../../.agents/skills/coreldraw-order-estimate/scripts/estimate.mjs';
import { collectSuggestions, confirmedAnswers, geometryContext } from './provider.mjs';

const normalize = text => (text ?? '').normalize('NFC').toLowerCase().replaceAll('ё', 'е').trim();
const unique = values => [...new Set(values)];
const quantityPattern = /(?<![\p{L}\d.,-])(\d{1,9})\s*(шт(?:ук(?:а|и)?)?|лист(?:а|ов)?|блок(?:а|ов)?)(?![\p{L}\d])/giu;
const labeledQuantity = /^тираж\s*[:=]?\s*(\d{1,9})\.?$/u;
const perDesignQuantity = /^кажд(?:ую|ый|ое|ого)\s+по\s+(\d{1,9})\s*шт(?:ук(?:а|и)?)?\.?$/u;
const labeledCut = /^(?:резка\s*[:=]\s*)?контурная резка$/u;
const namedFilm = new Map([
  ['matte vinyl','Матовая плёнка'], ['glossy vinyl','Глянцевая плёнка'], ['clear vinyl','Прозрачная плёнка'],
]);
const labeledFilm = text => namedFilm.get(text.match(/^(?:материал|носитель)\s*[:=]\s*(.+)$/u)?.[1]);
const sheetUnit = unit => /^(лист|блок)/u.test(normalize(unit));
const knownMaterial = /прозрач(?:ка|ке|н\p{L}*\s+пленк\p{L}*)|матов\p{L}*|глян(?:ец|цев\p{L}*)|термопленк\p{L}*|флекс|холст\p{L}*|фотобумаг\p{L}*|бумаг\p{L}*/u;
const cutPattern = /(?<!\p{L})(без\s+резки|с\s+резкой|резка\s*[:=]\s*(?:да|нет))(?!\p{L})/gu;
const jointPattern = /^(совместная печать|единый печатный блок)$/u;
const marksPattern = /^(marks|registration marks|метки(?: резки| печати)?|приводочные метки)$/u;
const auxiliaryPattern = /^(cut[\s_-]*contour|контур резки|barcode|штрихкод|guides?|направляющие)$/u;
const cutContourPattern = /(?<!\p{L})(cut[\s_-]*contour|контур\s+резки)(?!\p{L})/u;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const bindingSchema = z.strictObject({
  orderId: z.string().min(1), revision: z.number().int().positive(),
  fileIndex: z.number().int().nonnegative(), sha256: hash,
  pageIndex: z.number().int().positive(), positionId: z.string().min(1),
});
const answerFields = {
  quantity: z.number().int().positive().max(999999999).optional(),
  material: z.string().trim().min(1).max(120).optional(),
  cut: z.enum(['yes', 'no']).optional(),
};
export const answerSchema = z.strictObject({
  binding: bindingSchema, ...answerFields, note: z.string().trim().min(1).max(500), origin:z.literal('model').optional(),
  geometryRef:z.string().regex(/^(?:td|vg):[1-9]\d*$/u).optional(),
}).refine(value => value.quantity !== undefined || value.material !== undefined || value.cut !== undefined ||
  value.geometryRef !== undefined);
export const versionAnswerSchema = z.strictObject({
  source:bindingSchema, print:bindingSchema, note:z.string().trim().min(1).max(500),
});
const pageKey = (fileIndex, pageIndex) => fileIndex + ':' + pageIndex;
const dimensions = box => box && [box.x0, box.y0, box.x1, box.y1].every(Number.isFinite) &&
  box.x1 > box.x0 && box.y1 > box.y0 ? { width: box.x1 - box.x0, height: box.y1 - box.y0 } : null;
const label = path => path.split(/[\\/]/u).at(-1);

function quantityTokens(value) {
  return [...normalize(value).matchAll(quantityPattern)].map(match => ({
    quantity: Number(match[1]), unit: sheetUnit(match[2]) ? 'block' : 'piece',
  })).filter(item => item.quantity > 0);
}

function materialValues(value) {
  const clean = normalize(value);
  const hits = [];
  if (/прозрач(?:ка|ке|н\p{L}*\s+пленк\p{L}*)/u.test(clean)) hits.push('Прозрачная плёнка');
  if (/(?<!\p{L})(термопленк\p{L}*|флекс)(?!\p{L})/u.test(clean))
    hits.push(clean.match(/термопленк/u) ? 'Термоплёнка' : 'Флекс');
  if (/(?<!\p{L})холст\p{L}*/u.test(clean)) hits.push('Холст');
  const paper = clean.match(/(?<!\p{L})(фотобумага|бумага)(?:\s+(\d{2,3})\s*г(?:\/м[²2])?)?(?!\p{L})/u);
  if (paper) hits.push((paper[1] === 'бумага' ? 'Бумага' : 'Фотобумага') + (paper[2] ? ' ' + paper[2] + ' г/м²' : ''));
  if (!hits.length) {
    if (/(?<!\p{L})(мат|ма{2,}т+|матов\p{L}*)(?!\p{L})/u.test(clean)) hits.push('Матовая плёнка');
    if (/(?<!\p{L})(глянец|глянцев\p{L}*)(?!\p{L})/u.test(clean)) hits.push('Глянцевая плёнка');
  }
  return hits;
}

function cutValues(value) {
  return [...normalize(value).matchAll(cutPattern)].map(x => /без|нет/u.test(x[1]) ? 'no' : 'yes');
}

function mayBeCutContour(item) {
  if ([item.layer,item.name,item.stroke?.color?.name].some(value => cutContourPattern.test(normalize(value))))
    return true;
  if (item.type === 'clipframe' || !item.stroke) return false;
  const noFill = !item.fill?.fill || item.fill.fill === 'none';
  return /spot|плашеч/u.test(normalize(item.stroke.color?.model)) ||
    (noFill && (item.closed === true || ['rect','ellipse','polygon'].includes(item.type)));
}

function isNote(item) {
  if (item.type !== 'text' || item.text_truncated) return false;
  const text = normalize(item.text);
  if (labeledQuantity.test(text) || perDesignQuantity.test(text) || labeledCut.test(text) || labeledFilm(text)) return true;
  if (jointPattern.test(text)) return true;
  if (!text.match(quantityPattern) && !knownMaterial.test(text) && !cutValues(text).length) return false;
  const left = text.replace(quantityPattern, '').replace(cutPattern, '')
    .replace(/(?<!\p{L})(тираж|по|наклейки|материал|пленка|мат)(?!\p{L})/gu, '')
    .replace(new RegExp(knownMaterial.source, 'gu'), '').replace(/\d{2,3}\s*г(?:\/м[²2])?/gu, '')
    .replace(/[\s,.:;—-]/gu, '');
  return left.length === 0;
}

function coverage(objects) {
  if (!objects.length || objects.some(item => !dimensions(item.bounds_mm))) return null;
  return objects.reduce((total, { bounds_mm: b }) => ({
    x0: Math.min(total.x0, b.x0), y0: Math.min(total.y0, b.y0),
    x1: Math.max(total.x1, b.x1), y1: Math.max(total.y1, b.y1),
  }), { ...objects[0].bounds_mm });
}

function regularGrid(objects) {
  if (objects.length < 2 || objects.some(item => !dimensions(item.bounds_mm))) return false;
  const cells = objects.map(({ bounds_mm: b }) => [b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0]);
  const [,, width, height] = cells[0];
  const same = (a,b) => Math.abs(a-b) <= 0.1;
  if (cells.some(([, , w, h]) => !same(w,width) || !same(h,height))) return false;
  const axes = [0,1].map(axis => {
    const values = [];
    for (const value of cells.map(cell => cell[axis]).sort((a,b) => a-b))
      if (!values.length || !same(values.at(-1),value)) values.push(value);
    return values;
  });
  const [xs,ys] = axes;
  const spaced = (axis, extent) => axis.slice(1).every((x,i) =>
    x - axis[i] >= extent - 0.1 && same(x - axis[i], axis[1] - axis[0]));
  if (xs.length * ys.length !== cells.length || !spaced(xs,width) || !spaced(ys,height)) return false;
  return new Set(cells.map(([x,y]) =>
    xs.findIndex(v => same(v,x)) + ':' + ys.findIndex(v => same(v,y)))).size === cells.length;
}

function fitsPage(bounds, page) {
  if (!bounds || ![page.width_mm,page.height_mm].every(v => Number.isFinite(v) && v > 0)) return false;
  // Conservative evidence for ordinary small technological margins on all sides.
  return [bounds.x0, bounds.y0, page.width_mm - bounds.x1, page.height_mm - bounds.y1]
    .every(margin => margin >= -0.1 && margin <= 5);
}

function outerRectangle(roots) {
  const box = roots.length >= 2 && coverage(roots);
  if (!box) return;
  const candidates = roots.filter(item => {
    if (item.type !== 'rect' || !item.fill?.fill || item.fill.fill === 'none' || mayBeCutContour(item))
      return false;
    // TraceDraw supplies the transform. Rotated or skewed frames cannot be confirmed by their AABB.
    if (item.transform && (Math.abs(item.transform[1]) > 1e-8 || Math.abs(item.transform[2]) > 1e-8))
      return false;
    const b = item.bounds_mm;
    return b.x0 <= box.x0 + 0.1 && b.y0 <= box.y0 + 0.1 &&
      b.x1 >= box.x1 - 0.1 && b.y1 >= box.y1 - 0.1;
  });
  if (candidates.length === 1) return candidates[0];
}

function placedDesignBlocks(page, roots, evidence, marks, byRoot) {
  const instructions = evidence.filter(({source,text}) =>
    source.startsWith('Подпись ') && perDesignQuantity.test(normalize(text)));
  if (!instructions.length || marks.length || roots.length < 2 ||
    evidence.some(item => !instructions.includes(item) && quantityTokens(item.text).length)) return null;
  const repeats = unique(instructions.map(({text}) => Number(normalize(text).match(perDesignQuantity)[1])));
  if (repeats.length !== 1 || repeats[0] < 2) return null;

  const series = new Map(), footprints = new Map(), review = new Set();
  const round = value => Math.round(value * 10);
  for (const root of roots) {
    const b = root.bounds_mm, size = dimensions(b);
    if (root.type !== 'group' || !size) return null;
    const parts = byRoot.get(root.ref).slice(1).filter(item => item.visible && item.printable);
    if (!parts.length || parts.some(item => !dimensions(item.bounds_mm) || item.text_truncated)) return null;
    // Compare placement-independent object composition. A different label remains a separate series.
    const footprint = [round(size.width),round(size.height)].join(':');
    const key = JSON.stringify([footprint, parts.map(({type,bounds_mm:c,text,fill,stroke,closed}) =>
      [type,round(c.x0-b.x0),round(c.y0-b.y0),round(c.x1-c.x0),round(c.y1-c.y0),
        text ?? '',fill?.fill,stroke?.color?.model,stroke?.color?.name,closed])]);
    if (parts.some(item => ['bitmap','clipframe','other'].includes(item.type))) review.add(footprint);
    if (!series.has(footprint)) series.set(footprint,new Map());
    const variants = series.get(footprint);
    variants.set(key,(variants.get(key) ?? 0) + 1);
    if (!footprints.has(footprint)) footprints.set(footprint,[]);
    footprints.get(footprint).push(root);
  }
  const blocks = [];
  for (const [footprint,group] of footprints) {
    const bounds = coverage(group), size = dimensions(bounds);
    const productSizes = group.map(item => dimensions(item.bounds_mm));
    const productsArea = productSizes.reduce((sum,p) => sum + p.width * p.height,0);
    // The groups must form a full grid without significant gaps or areas billed twice.
    if (!regularGrid(group) || Math.abs(size.width * size.height - productsArea) > 0.1 * (size.width + size.height))
      return null;
    if (blocks.some(({ bounds: b }) => Math.min(b.x1,bounds.x1) - Math.max(b.x0,bounds.x0) > 0.1 &&
      Math.min(b.y1,bounds.y1) - Math.max(b.y0,bounds.y0) > 0.1)) return null;
    const preparedPage = footprints.size === 1 && fitsPage(bounds,page);
    const countMismatch = [...series.get(footprint).values()].some(count => count !== repeats[0]);
    const copyIssue = countMismatch ? 'Число размещённых повторов расходится с тиражом в подписи.' :
      review.has(footprint) ? 'Сверьте содержимое растровых или вложенных элементов в повторённых группах.' : null;
    blocks.push({ roots:group,marks:[],bounds,method:preparedPage ? 'page' : 'bounds',
      size:preparedPage ? {width:page.width_mm,height:page.height_mm} : size,productSizes,
      layout:{ preparedPage,regular:true,jointPrint:true },
      placedRepeat:repeats[0], copyIssue,
      reason:preparedPage ? 'Плотная раскладка совпадает с подготовленной страницей.' :
        'Плотная раскладка сгруппированных изделий. Площадь определена по внешнему габариту.' });
  }
  return blocks;
}

function regions(page, roots, notes, marks) {
  const box = coverage(roots);
  const grid = regularGrid(roots);
  const pageFits = fitsPage(box,page);
  const joint = notes.some(x => jointPattern.test(normalize(x.text)));
  const marked = marks.length >= 2 && marks.every(item => dimensions(item.bounds_mm))
    ? coverage([...roots, ...marks]) : null;
  // Marks supply evidence only when they enclose one identifiable grid.
  const sharedMarks = grid && marked && box && marked.x0 < box.x0 && marked.x1 > box.x1 &&
    marked.y0 < box.y0 && marked.y1 > box.y1;
  if (box && roots.length >= 2 && (joint || sharedMarks || grid && pageFits)) {
    const bound = sharedMarks ? marked : box;
    const preparedPage = fitsPage(bound,page) && (grid || joint);
    return [{ roots, marks: sharedMarks ? marks : [], method: preparedPage ? 'page' : 'bounds',
      size: preparedPage ? { width: page.width_mm, height: page.height_mm } : dimensions(bound),
      layout: { preparedPage, regular: grid, jointPrint: joint, sharedMarks: Boolean(sharedMarks) },
      productSizes: roots.map(x => dimensions(x.bounds_mm)),
      reason: preparedPage ? 'Единая раскладка соответствует всем четырём краям подготовленной страницы.' :
        'Подтверждена общая печать. Использован полный габарит раскладки с промежутками.' }];
  }
  if (roots.length === 1 && box) return [{ roots, marks: [], method: 'single', size: dimensions(box),
    reason: roots[0].type === 'clipframe' ? 'Габариты внешней рамки PowerClip.' : 'Единственный печатный макет на странице.' }];
  if (box && !marks.length) {
    const toleranceMm = 0.1;
    const enclosing = roots.filter(item => {
      if (!['curve','path'].includes(item.type) || !item.closed || !item.fill?.fill ||
        item.fill.fill === 'none' || mayBeCutContour(item)) return false;
      const {x0,y0,x1,y1} = item.bounds_mm;
      return x0 <= box.x0 + toleranceMm && y0 <= box.y0 + toleranceMm &&
        x1 >= box.x1 - toleranceMm && y1 >= box.y1 - toleranceMm;
    });
    if (enclosing.length === 1) return [{ roots, marks: [], method: 'single',
      size: dimensions(enclosing[0].bounds_mm),
      reason: 'Габарит единственной внешней замкнутой залитой кривой охватывает все печатные элементы макета.' }];
  }
  const touches = (a,b) => Math.min(a.x1,b.x1) - Math.max(a.x0,b.x0) >= -0.1 &&
    Math.min(a.y1,b.y1) - Math.max(a.y0,b.y0) >= -0.1;
  if (box && roots.length >= 2 && roots.length <= 1000 && !grid && !marks.length &&
      !roots.some((a,i) => roots.slice(i+1).some(b => touches(a.bounds_mm,b.bounds_mm))))
    return roots.map(root => ({ roots: [root], marks: [], method: 'independent', size: dimensions(root.bounds_mm),
      reason: 'Отдельный печатный макет с собственным непересекающимся габаритом.' }));
  return [{ roots, marks: [], method: null, size: null, reason: !roots.length ? 'Проверьте назначение страницы и наличие печатного макета.' :
    'Уточните границы изделий и назначение элементов. Снимка недостаточно для выбора метода.' }];
}

function groupItems(file) {
  const pages = new Map();
  const refs = new Map();
  const reference = file.backend === 'vgcore' ? /^vg:[1-9]\d*$/u : /^td:[1-9]\d*$/u;
  if (file.pages.length !== file.total_pages || file.pages.some((page,i) => page.page_index !== i + 1))
    throw Error('Снимок не содержит полный список страниц.');
  for (const item of file.items) {
    if (!item || typeof item.ref !== 'string' || !reference.test(item.ref) || refs.has(item.ref) ||
        typeof item.visible !== 'boolean' || typeof item.printable !== 'boolean' ||
        (item.page_index !== null && !file.pages[item.page_index - 1]) ||
        (item.parent !== null && (!refs.has(item.parent) || refs.get(item.parent).page_index !== item.page_index)))
      throw Error('Нарушена привязка объектов к страницам снимка.');
    refs.set(item.ref,item);
    if (!pages.has(item.page_index)) pages.set(item.page_index,[]);
    pages.get(item.page_index).push(item);
  }
  return pages;
}

function findVersions(files, pageEvidence) {
  const result = [];
  const keys = new Set();
  function add(sourceFile, sourcePage, printFile, printPage, evidence) {
    const sourceKey = pageKey(sourceFile,sourcePage), printKey = pageKey(printFile,printPage);
    if (sourceKey === printKey || !pageEvidence.has(sourceKey) || !pageEvidence.has(printKey)) return;
    const pair = [sourceKey,printKey].sort().join('/');
    if (keys.has(pair)) return;
    keys.add(pair);
    const quantities = (key,unit) => unique(pageEvidence.get(key).flatMap(x => quantityTokens(x.text))
      .filter(x => x.unit === unit).map(x => x.quantity));
    const different = ['piece','block'].map(unit => [quantities(sourceKey,unit),quantities(printKey,unit)])
      .find(([a,b]) => a.length && b.length && !a.some(value => b.includes(value)));
    result.push({ sourceFile, sourcePage, printFile, printPage, confirmed: false, ...evidence,
      reason: different ? 'Тираж в задании — ' + different[0].join(', ') + ', в раскладке — ' + different[1].join(', ') +
        '. Сверьте состав до сравнения площадей.' :
        'Возможная связь задания и печати. Подтвердите состав, тиражи и роли обеих версий перед сравнением площадей.' });
  }
  for (const [fileIndex,file] of files.entries()) {
    for (const candidate of file.version_candidates ?? [])
      add(fileIndex,candidate.source_page,fileIndex,candidate.print_page, {
        evidence: candidate.same_bitmap ? 'Общий растр по данным TraceDraw.' : 'Кандидат TraceDraw.',
        contourCount: candidate.contour_count, maxDeviationMm: candidate.max_deviation_mm,
      });
  }
  const sources = [], prints = [];
  for (const [index,file] of files.entries()) {
    const name = normalize(label(file.path));
    for (const page of file.pages) {
      const hint = name + ' ' + normalize(page.name);
      if (/(?<!\p{L})(задание|исходник|assignment)(?!\p{L})/u.test(hint)) sources.push([index,page.page_index]);
      if (/(?<!\p{L})(печать|раскладка|print data)(?!\p{L})/u.test(hint)) prints.push([index,page.page_index]);
    }
  }
  // With many possible pairs, keep source/print roles unresolved without a cross product.
  if (sources.length === 1 && prints.length === 1)
    add(...sources[0], ...prints[0], { evidence: 'Названия задания и печати требуют проверки.' });
  else if (sources.length && prints.length)
    for (const [fileIndex, pageIndex] of [...sources,...prints])
      result.push({ sourceFile:fileIndex, sourcePage:pageIndex, printFile:fileIndex, printPage:pageIndex,
        confirmed:false, reason:'Несколько возможных пар. Уточните соответствие исходных и печатных страниц.' });
  const seen = new Map();
  for (const [index,file] of files.entries()) {
    if (seen.has(file.source_sha256)) {
      const previous = seen.get(file.source_sha256);
      for (const page of file.pages)
        add(previous,page.page_index,index,page.page_index,{ evidence: 'Контрольные суммы файлов совпали.' });
    } else seen.set(file.source_sha256,index);
  }
  return result;
}

function scalar(evidence, extract) {
  const values = evidence.flatMap(({ text, source }) => extract(text).map(value => ({ value, source })));
  const distinct = unique(values.map(item => item.value));
  return { value: distinct.length === 1 ? distinct[0] : null, candidates: distinct,
    source: distinct.length === 1 ? unique(values.map(x => x.source)).join(', ') : null };
}

function ruleMap(position, page, conditions) {
  const { method, issues, quantity, material, cut, allowanceMm, quantitySource } = position;
  const methods = ['page','bounds','single','independent'];
  const names = ['Подготовленная страница','Общий габарит блока','Одиночное изделие','Самостоятельные изделия'];
  const exclusions = {
    page: method === 'bounds' ? 'Границы общей раскладки требуют собственного габарита.' : 'Общая раскладка не установлена.',
    bounds: method === 'page' ? 'Подготовленная страница включает поля и промежутки.' : 'Общий блок не установлен.',
    single: method === 'independent' ? 'На странице несколько отдельных позиций.' : 'Макеты входят в общий блок.',
    independent: method === 'single' ? 'На странице определён один макет.' : 'Отдельный учёт элементов удвоил бы площадь блока.',
  };
  const records = methods.map((key,i) => ({ number:i+1, status: !method ? 'review' : method === key ? 'applied' : 'excluded',
    reason: names[i] + ' · ' + (method === key || !method ? position.reason : exclusions[key]) }));
  return [...records,
    { number:5, status:'checked', reason:'Проверена страница ' + page.page_index + ' и её объекты, включая область за её пределами.' },
    { number:6, status:quantity ? 'applied':'review', reason:quantity ? 'Тираж для выбранной единицы · ' + quantity : 'Требуется тираж для выбранной единицы.' },
    { number:7, status:conditions.version ? 'review':'checked', reason:conditions.version ?? 'Сопоставление снимков не выявило подтверждённой пары версий.' },
    { number:8, status:material && cut ? 'checked':'review', reason:material && cut
      ? 'Материал и резка указаны. Тариф применяется на этапе расчёта стоимости.' : 'Уточните материал и способ резки.' },
    { number:9, status:issues.length ? 'review':'checked', reason:issues.length ? 'Остались вопросы к позиции.' : 'Данные подготовлены к проверке оператором.' },
    { number:10, status:quantitySource ? 'checked':'review', reason:quantitySource ?? 'Сопоставьте имя страницы, файла, папки и служебные подписи.' },
    { number:11, status:allowanceMm ? 'applied': !method || position.isSticker && !cut ? 'review':'excluded', reason:allowanceMm
      ? 'К полным ширине и высоте отдельной наклейки с резкой добавлено по 5 мм.' :
        position.quantityUnit === 'block' ? 'Для целого блока припуск для отдельных наклеек исключён.' : 'Припуск требует отдельной наклейки с подтверждённой резкой.' },
    { number:12, status:conditions.version ? 'review':'excluded', reason:conditions.version
      ? 'Для сравнения площадей подтвердите состав и тиражи соответствующих версий.' : 'Подтверждённой пары для сравнения нет.' },
  ];
}

function sameBinding(a,b) { return Object.keys(bindingSchema.shape).every(key => a[key] === b[key]); }

function compareVersions(versions, positions, inputs, answers) {
  const grouped = new Map(), degrees = new Map(), used = new Set();
  for (const position of positions) {
    const key = pageKey(position.binding.fileIndex,position.binding.pageIndex);
    if (!grouped.has(key)) grouped.set(key,[]);
    grouped.get(key).push(position);
  }
  for (const pair of versions)
    for (const key of [pageKey(pair.sourceFile,pair.sourcePage),pageKey(pair.printFile,pair.printPage)])
      degrees.set(key,(degrees.get(key) ?? 0) + 1);
  for (const pair of versions) {
    const a = pageKey(pair.sourceFile,pair.sourcePage), b = pageKey(pair.printFile,pair.printPage);
    const [source] = grouped.get(a) ?? [], [print] = grouped.get(b) ?? [];
    if (a === b || degrees.get(a) !== 1 || degrees.get(b) !== 1 ||
        grouped.get(a)?.length !== 1 || grouped.get(b)?.length !== 1) continue;
    pair.sourceBinding = source.binding;
    pair.printBinding = print.binding;
    pair.canConfirm = [source,print].every(p => p.method && p.issues.every(issue => issue.kind === 'version'));
    const matches = answers.filter(x => sameBinding(source.binding,x.source) && sameBinding(print.binding,x.print));
    if (matches.length > 1) throw Error('Связь версий уточнена несколько раз.');
    const answer = matches[0];
    if (!answer) continue;
    used.add(answer);
    pair.note = answer.note;
    if (!pair.canConfirm) continue;
    pair.confirmed = true;
    const sourceInput = inputs.get(source.binding.positionId), printInput = inputs.get(print.binding.positionId);
    if ((source.quantityUnit === print.quantityUnit && source.quantity !== print.quantity) ||
        (source.quantityUnit !== print.quantityUnit && !(sourceInput.kind === 'наклейка' && printInput.kind === 'блок'))) {
      pair.reason = 'Тиражи или единицы тиража расходятся. Сверьте количество в задании и раскладке.';
    } else {
      const compared = estimate({items:[printInput],assignment:[sourceInput],compositionConfirmed:true});
      pair.comparison = compared.comparison;
      pair.reason = [compared.comparison.action,...compared.comparison.reasons].join('. ');
      if (compared.comparison.action === 'Принять раскладки') {
        source.versionRole = 'assignment';
        print.versionRole = 'print';
        print.orderArea = compared.order;
        for (const position of [source,print]) {
          position.issues = position.issues.filter(issue => issue.kind !== 'version');
          position.rules[6] = { number:7,status:'applied',reason:'Состав и роли версий проверены оператором. ' + answer.note };
          position.rules[8] = { number:9,status:'checked',reason:'Данные подготовлены к проверке оператором.' };
          position.rules[11] = { number:12,status:'applied',
            reason:'Сверка завершена. В площадь заказа входит только печатная версия.' };
        }
        continue;
      }
    }
    for (const position of [source,print]) {
      position.issues = position.issues.map(issue => issue.kind === 'version' ? { ...issue,message:pair.reason } : issue);
      position.rules[11] = { number:12,status:'review',reason:pair.reason };
    }
  }
  if (used.size !== answers.length) throw Error('Связь версий потеряла привязку к снимку или ревизии заказа.');
}

export async function qualify(snapshot, answers = [], provider, automatic = false) {
  const { orderId, revision, files } = snapshot;
  if (typeof orderId !== 'string' || !Number.isSafeInteger(revision) || revision < 1 || !Array.isArray(files) || !files.length)
    throw Error('Проверьте заказ и ревизию сохранённых снимков.');
  const checkedAnswers = z.array(answerSchema).safeParse(answers);
  if (!checkedAnswers.success) throw Error('Некорректное уточнение. Проверьте поля и основание.');
  const checkedVersions = z.array(versionAnswerSchema).safeParse(snapshot.versionAnswers ?? []);
  if (!checkedVersions.success) throw Error('Некорректное уточнение связи версий.');
  const savedAnswers = checkedAnswers.data;
  const pageWork = [];
  const pageEvidence = new Map();
  for (const [fileIndex,file] of files.entries()) {
    if (!hash.safeParse(file?.source_sha256).success || typeof file.path !== 'string' ||
      !Array.isArray(file.pages) || !Array.isArray(file.items) || !file.pages.length)
      throw Error('Неполный снимок CDR.');
    const grouped = groupItems(file);
    const filesPath = file.path.split(/[\\/]/u).filter(Boolean);
    const generic = [{ text: filesPath.at(-1), source:'Имя файла' }, { text: filesPath.at(-2), source:'Имя папки' }];
    for (const page of file.pages) {
      const all = grouped.get(page.page_index) ?? [];
      const top = all.filter(x => x.parent === null);
      const notes = top.filter(x => x.visible && isNote(x));
      const marks = top.filter(x => x.visible && marksPattern.test(normalize(x.layer)));
      const auxiliary = new Set([...notes,...marks].map(x => x.ref));
      const roots = top.filter(x => x.visible && x.printable && !auxiliary.has(x.ref) &&
        !auxiliaryPattern.test(normalize(x.layer)));
      const evidence = [...generic, ...(!page.name_truncated && page.name ? [{ text:page.name,source:'Имя страницы' }] : []),
        ...notes.map(x => ({text:x.text,source:'Подпись ' + x.ref}))];
      pageEvidence.set(pageKey(fileIndex,page.page_index),evidence);
      pageWork.push({ fileIndex,file,page,all,top,notes,marks,roots,evidence,masters: grouped.get(null) ?? [] });
    }
  }
  const versions = findVersions(files,pageEvidence);
  const links = new Map();
  for (const version of versions)
    for (const key of [pageKey(version.sourceFile,version.sourcePage),pageKey(version.printFile,version.printPage)])
      links.set(key,version.reason);
  const positions = [], usedAnswers = new Set(), inputs = new Map(), modelEvidence = new Map();
  for (const {fileIndex,file,page,all,top,notes,marks,roots,evidence,masters} of pageWork) {
    const rootRefs = new Set(roots.map(item => item.ref));
    const noteRefs = new Set(notes.map(item => item.ref));
    const ancestors = new Map(), byRoot = new Map();
    for (const item of all) {
      const root = item.parent === null ? item.ref : ancestors.get(item.parent);
      ancestors.set(item.ref,root);
      if (!byRoot.has(root)) byRoot.set(root,[]);
      byRoot.get(root).push(item);
    }
    const areas = placedDesignBlocks(page,roots,evidence,marks,byRoot) ?? regions(page,roots,notes,marks);
    const service = [...byRoot].filter(([root]) => !rootRefs.has(root)).flatMap(([,items]) => items);
    for (const [areaIndex,initialArea] of areas.entries()) {
      let area = initialArea;
      const positionId = pageKey(fileIndex,page.page_index) + ':' + (area.roots[0]?.ref ?? 'empty');
      const binding = { orderId,revision,fileIndex,sha256:file.source_sha256,pageIndex:page.page_index,positionId };
      const manual = savedAnswers.filter(x => sameBinding(binding,x.binding));
      if (manual.length > 1) throw Error('Для позиции передано несколько записей уточнения.');
      const applied = manual[0];
      if (applied) usedAnswers.add(applied);
      const version = links.get(pageKey(fileIndex,page.page_index));
      const truncated = page.name_truncated || top.some(item => item.type === 'text' && item.text_truncated);
      const uncertainGeometry = (file.warnings ?? []).some(warning => !/^Проверьте габариты перед расчётом|^У печатаемых объектов без подтверждённых габаритов|^TraceDraw уменьшил разрешение/u.test(warning));
      const frame = !area.method && !marks.length && !uncertainGeometry && !truncated && !version
        ? outerRectangle(area.roots) : undefined;
      if (applied?.geometryRef) {
        if (applied.geometryRef !== frame?.ref) throw Error('Предложенная граница больше не подтверждается снимком.');
        area = {...area,method:'single',size:dimensions(frame.bounds_mm),
          reason:'Модель указала внешнюю залитую рамку. Её габарит охватывает все печатные элементы снимка.'};
      }
      const block = area.method === 'page' || area.method === 'bounds';
      const sources = areas.length === 1 || area.placedRepeat ? evidence : area.roots
        .filter(x => x.name).map(x => ({text:x.name,source:'Имя объекта ' + x.ref}));
      const artwork = area.roots.flatMap(root => byRoot.get(root.ref));
      const contourCandidates = [...masters,...service,...artwork];
      const contourPossible = contourCandidates.some(mayBeCutContour);
      // A quantity repeated in the filename and notes is one value, not a sum.
      const quantities = scalar(sources,text => (perDesignQuantity.test(normalize(text)) ? [] : quantityTokens(text))
        .filter(v => !block || v.unit === 'block')
        .filter(v => block || v.unit === 'piece').map(v => v.quantity));
      const materials = scalar(sources,materialValues);
      const cuts = scalar(sources,cutValues);
      const technicalNotes = sources.filter(({source}) => source.startsWith('Подпись ')).map(({text}) => normalize(text));
      const quantityHints = unique(technicalNotes.map(text => Number(text.match(labeledQuantity)?.[1]))
        .filter(value => Number.isInteger(value) && value > 0));
      const materialHints = unique(technicalNotes.map(labeledFilm).filter(Boolean));
      const cutHint = technicalNotes.some(text => labeledCut.test(text));
      const quantityConflict = !block && unique([...quantities.candidates,...quantityHints]).length > 1;
      const materialConflict = unique([...materials.candidates,...materialHints]).length > 1;
      const quantityMentioned = [...evidence,...sources].some(({text}) =>
        normalize(text).match(quantityPattern) || labeledQuantity.test(normalize(text)));
      const defaultQuantity = area.roots.length && !truncated && !quantityMentioned ? 1 : null;
      const quantity = applied?.quantity ?? (quantityConflict ? null : quantities.value ??
        (area.placedRepeat && !area.copyIssue ? 1 : defaultQuantity));
      const material = applied?.material ?? (materialConflict ? null : materials.value);
      const canInferNoCut = area.roots.length > 0 && !contourPossible && !uncertainGeometry && !truncated;
      const cut = applied?.cut ?? (cuts.value === 'yes' && canInferNoCut || cuts.value === 'no' && (contourPossible || cutHint)
        ? null : cuts.value) ?? (cuts.candidates.length === 0 && canInferNoCut &&
          !sources.some(({text}) => labeledCut.test(normalize(text))) ? 'no' : null);
      const issues = [];
      const add = (kind,message) => issues.push({ kind,message });
      if (version) add('version',version);
      if (!area.method) add('geometry',file.backend !== 'vgcore' &&
        area.roots.some(item => item.type === 'group' && !item.bounds_mm)
        ? 'TraceDraw не измерил часть групп. Проверьте габариты через VGCore.' : area.reason);
      if (!quantity) add('quantity',quantityConflict || quantities.candidates.length > 1 ? 'Найдены разные тиражи · ' + unique([...quantities.candidates,...quantityHints]).join(', ') :
        area.copyIssue ?? (evidence.some(({text}) => perDesignQuantity.test(normalize(text))) ?
          'Указан тираж каждой серии. Сверьте число серий и экземпляров в раскладке.' :
          block ? 'Сколько целых листов или блоков печатать?' : 'Какой общий тираж этой позиции в штуках?'));
      if (!material) add('material',materialConflict ? 'Источники указывают разные материалы · ' + unique([...materials.candidates,...materialHints]).join(', ') :
        'На каком материале печатать эту позицию?');
      if (!cut) add('cut',cuts.candidates.length > 1 ? 'Найдены противоречивые указания о резке.' :
        contourPossible ? 'Найден возможный контур. Подтвердите необходимость резки.' :
        cuts.value === 'yes' && canInferNoCut ? 'Указана резка, но контур в снимке не найден. Уточните задание.' :
        'Нужна ли резка для этой позиции?');
      if (uncertainGeometry) add('snapshot','Проверьте предупреждения TraceDraw перед использованием снимка.');
      if (truncated)
        add('snapshot','Часть имён или надписей обрезана. Сверьте полное содержание перед использованием тиража.');
      if (automatic && !uncertainGeometry && !truncated && !applied && !version && issues.length) {
        const hints = {};
        if (area.method && !quantity && !quantityConflict && !block && !quantities.candidates.length && quantityHints.length)
          hints.quantity = quantityHints;
        if (!material && !materialConflict && materialHints.length)
          hints.material = materialHints;
        const closedNamedContour = contourCandidates.some(item => item.visible && item.closed === true &&
          cutContourPattern.test(normalize(item.stroke?.color?.name)));
        if (!cut && !cuts.candidates.length && closedNamedContour && cutHint)
          hints.cut = ['yes'];
        const context = geometryContext(artwork,frame?.ref);
        if (Object.keys(hints).length || issues.some(issue => issue.kind === 'geometry') && context.objects.length)
          modelEvidence.set(positionId,{hints,context});
      }
      const isSticker = /(?<!\p{L})(наклейк\p{L}*|стикер\p{L}*)(?!\p{L})/u.test(normalize(sources.map(x => x.text).join(' ')));
      const own = new Set(area.roots.map(x => x.ref));
      const common = new Set(area.marks.map(x => x.ref));
      const objects = areas.length === 1 ? all : [
        ...area.roots.flatMap(root => byRoot.get(root.ref)), ...(areaIndex === 0 ? service : []),
      ];
      const roles = [
        ...(areaIndex === 0 ? masters.map(item => ({ref:item.ref,role:'master'})) : []),
        ...objects.map(item => {
          const root = ancestors.get(item.ref);
          let role;
          if (!item.visible) role = 'hidden';
          else if (common.has(root)) role = 'mark';
          else if (!item.printable || auxiliaryPattern.test(normalize(item.layer)) ||
            marksPattern.test(normalize(item.layer)) || noteRefs.has(root)) role = 'service';
          else if (!own.has(root)) role = 'other';
          else if (item.parent !== null) role = 'contained';
          else role = area.method ? 'product' : 'uncertain';
          return { ref:item.ref,role };
        }),
      ];
      const widthMm = area.size?.width ?? null, heightMm = area.size?.height ?? null;
      let orderArea = null, productsArea = null, printArea = null, allowanceMm = 0;
      if (area.method) {
        const input = {
          id:positionId, kind:block ? 'блок' : isSticker && cut === 'yes' ? 'наклейка' : 'изделие',
          width:widthMm,height:heightMm,quantity:quantity ?? undefined,material:material ?? undefined,
          cut:cut === 'yes' ? 'да' : cut === 'no' ? 'нет' : undefined,
          ...(block && { layout:area.layout, products:area.productSizes.map((size,i) =>
            ({ ...size, id:positionId + '/изделие-' + (i+1),placed:1 })) }),
        };
        const calculated = estimate({items:[input]}).rows[0];
        inputs.set(positionId,input);
        allowanceMm = calculated.extra;
        productsArea = calculated.productsArea ?? null;
        printArea = calculated.printArea ?? calculated.raw;
        if (!issues.length) orderArea = calculated.area;
      }
      const confirmedSource = applied?.origin === 'model' ? 'Техпометка в снимке, сверенная моделью' : 'Уточнение оператора';
      const position = { binding,fileName:label(file.path),pageName:page.name ?? null,method:area.method,
        reason:area.reason, excludedMethods: ['page','bounds','single','independent'].filter(key => area.method && key !== area.method),
        widthMm,heightMm,quantity,material,cut,quantityUnit:block ? 'block':'piece',quantitySource:applied?.quantity
          ? confirmedSource : quantities.source ?? (area.placedRepeat && !area.copyIssue ? 'Подпись о тираже каждой серии · ' +
            area.placedRepeat + ' шт. уже в раскладке, печатать блок один раз.' :
            defaultQuantity ? 'По умолчанию, тираж в снимке не указан.' : null),
        materialSource:applied?.material ? confirmedSource : materials.source,
        cutSource:applied?.cut ? confirmedSource : cut
          ? cuts.source ?? 'По умолчанию, контур резки в снимке не найден.' : null,isSticker,
        printArea,productsArea,orderArea,allowanceMm,issues,roles };
      position.rules = ruleMap(position,page,{version});
      positions.push(position);
    }
  }
  if (usedAnswers.size !== savedAnswers.length) throw Error('Уточнение потеряло привязку к снимку или ревизии заказа.');
  compareVersions(versions,positions,inputs,checkedVersions.data);
  let modelStatus;
  if (automatic) {
    modelStatus = modelEvidence.size ? 'unconfirmed' : 'noEvidence';
    if (modelEvidence.size) {
      try {
        const verified = await confirmedAnswers(positions,modelEvidence,provider);
        if (verified.length) return {
          ...await qualify(snapshot,[...savedAnswers,...verified]), modelStatus:'applied',
        };
      } catch {
        modelStatus = 'unavailable';
      }
    }
  } else {
    await collectSuggestions(positions,provider);
  }
  const questions = positions.reduce((sum,p) => sum + p.issues.length,0);
  return { orderId,revision,rulesVersion:'1.5',status:questions ? 'unresolved':'review',questions,positions,versions,answers:savedAnswers,modelStatus,
    versionAnswers:checkedVersions.data };
}
