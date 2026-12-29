import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { estimate } from '../.agents/skills/coreldraw-order-estimate/scripts/estimate.mjs';

const item = (width, height, quantity = 1, props = {}) =>
  ({ kind: 'изделие', width, height, quantity, material: 'плёнка', cut: 'нет', ...props });
const sticker = (w, h, q) => item(w, h, q, { kind: 'наклейка', cut: 'да' });
const block = (w, h) => item(w, h, 1, { kind: 'блок', cut: 'да' });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, a + ' ≠ ' + b);

for (const [label, items, expected] of [
  ['площадь подготовленного листа без припуска', [block(1226, 290)], 0.35554],
  ['четыре экземпляра изделия', [item(200, 355.556, 4)], 0.2844448],
  ['таблички и прямоугольник', [item(390, 120, 3, { placed: 3 }), item(428.625, 346.27)], 0.28881997875],
  ['один длинный блок', [block(480.0762, 2250.0762)], 1.08020803180644],
  ['площадь по измеренному габариту группы', [block(450.346, 415.264)], 0.187012481344],
  ['изделие без припуска', [item(300, 400)], 0.12],
  ['площадь по переданному размеру рамки', [item(400, 300)], 0.12],
  ['сумма трёх блоков без промежуточного округления', [block(438.7218, 302.7215), block(467.8879, 776.2719), block(417.7779, 582.2219)], 0.73925819321472],
  ['разные тиражи', [item(210, 297, 10), item(210, 280), item(200, 200)], 0.7225],
  ['площадь рамки 800 × 600', [item(800, 600)], 0.48],
  ['вылеты и две фасовки', [sticker(132, 22, 250), sticker(140, 14, 500)], 2.30225],
]) test(label, () => near(estimate({ items }).order, expected));

test('заданный тираж одиночной наклейки применяется один раз после припуска', () => {
  const r = estimate({ items: [sticker(50, 40, 1000)] });
  near(r.file, 0.002);
  near(r.order, 2.475);
});

test('отдельные итоги по резке и материалу', () => {
  const r = estimate({ items: [item(290, 290, 1, { id: 'рамка' }), block(484.7251, 600.5517),
    item(200, 300, 1, { id: 'лист', material: 'бумага' })] });
  assert.equal(r.groups.length, 3);
  near(r.groups[0].area, 0.0841);
  near(r.groups[1].area, 0.29110248283767);
  assert.equal(r.provisional, false);
});

test('матов.cdr, исходное задание не прибавляется к раскладкам', () => {
  const data = JSON.parse(readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/references/example.json', import.meta.url)));
  const r = estimate(data);
  near(r.order, 0.394869);
  near(r.comparison.base, 0.85165);
  near(r.comparison.percent, 53.634826513239005);
  assert.equal(r.comparison.action, 'Невыясненное');
  assert.equal(r.provisional, true);
});

test('границы допуска в обе стороны до округления', () => {
  for (const sign of [-1, 1]) {
    for (const [difference, action] of [[100, 'Принять раскладки'], [100.001, 'Перепроверить'],
      [150, 'Перепроверить'], [150.001, 'Невыясненное']]) {
      const r = estimate({ items: [block(1000 + sign * difference, 1000)],
        assignment: [item(1000, 1000, 1, { cut: 'да' })], compositionConfirmed: true });
      assert.equal(r.comparison.action, action);
      assert.equal(r.provisional, difference > 100);
    }
  }
});

test('неполные и противоречивые данные', () => {
  assert.equal(estimate({ items: [{ kind: 'изделие', width: 10, height: 20 }] }).provisional, true);
  for (const bad of [[], [item(0, 1)], [item(12, 10, 0.5)], [item(10, 10, 1, { placed: 2 })]]) {
    assert.throws(() => estimate({ items: bad }));
  }
});

test('документация сохраняет 12 правил и порядок выбора метода', () => {
  const skill = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/SKILL.md', import.meta.url), 'utf8');
  const rules = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/references/rules.md', import.meta.url), 'utf8');
  const example = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/references/method-selection-example.md', import.meta.url), 'utf8');
  const section = skill.indexOf('## Обязательный выбор метода до расчёта');
  const measurement = skill.indexOf('## Измерение');
  assert.ok(section >= 0, 'В скилле нет обязательного этапа выбора метода');
  assert.ok(section < measurement, 'Выбор метода должен идти до измерения и арифметики');
  assert.match(skill, /все\s+12\s+правил|всех\s+12\s+правил/i);
  assert.match(skill, /готовый блок[\s\S]*без \+5 мм[\s\S]*без умножения|без \+5 мм[\s\S]*готовый блок[\s\S]*без умножения/i);
  assert.match(skill, /сомнение/i);
  assert.match(skill, /Невыясненное/i);
  assert.match(rules, /Порядок выбора метода/);
  assert.deepEqual([...rules.matchAll(/^## (\d+)\. /gm)].map(m => Number(m[1])),
    Array.from({ length: 12 }, (_, i) => i + 1));
  assert.match(rules, /блок[\s\S]*раньше[\s\S]*наклейк|наклейк[\s\S]*раньше[\s\S]*блок/i);
  assert.match(example, /1226\s*[×x]\s*290/);
  assert.match(example, /0[,.]35554/);
  assert.match(example, /не складываем|не прибавляем/i);
});

test('заказ № 3: площадь изделий и общий габарит печати учитываются раздельно', () => {
  const skill = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/SKILL.md', import.meta.url), 'utf8');
  assert.ok(skill.includes('Площадь изделий / площадь печати'), 'В отчёте не закреплён порядок двух площадей');

  const r = estimate({ items: [{ ...block(1000, 13000), products: [
    { id: 'А', width: 300, height: 400, placed: 60 },
    { id: 'Б', width: 400, height: 500, placed: 20 },
    { id: 'В', width: 200, height: 200, placed: 20 },
  ] }] });
  near(r.rows[0].productsArea, 12);
  near(r.rows[0].printArea, 13);
  near(r.file, 13);
  near(r.order, 13);
  near(r.groups[0].area, 13);
  assert.equal(r.rows.length, 1);
});

test('документация описывает два показателя площади для обоих методов', () => {
  const skill = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/SKILL.md', import.meta.url), 'utf8');
  const rules = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/references/rules.md', import.meta.url), 'utf8');
  const example = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/references/method-selection-example.md', import.meta.url), 'utf8');
  assert.match(skill, /площадь печати/i);
  assert.match(skill, /правил[ао]? 1[–-]2/i);
  assert.match(skill, /правил[ао] 1.*подготовленн(?:ой|ую) страниц[ыу]/i);
  assert.match(skill, /правил[ао] 2.*общ(?:ий|его) ограничивающ(?:ий|его) прямоугольник/i);
  assert.match(skill, /Площадь изделий \/ площадь печати[\s\S]*без припуска/i);
  assert.match(rules, /правило 1 — подготовленная страница.*правило 2 — общий ограничивающий прямоугольник/i);
  assert.match(example, /104[\s\S]*0[,.]260[\s\S]*0[,.]35554/);
  assert.match(example, /12[,.]000[\s\S]*\/[\s\S]*13[,.]000/);
});

test('заданный тираж 7 шт. сохраняется при неизвестной резке', () => {
  const r = estimate({ items: [item(400, 564.1508, 7, { cut: undefined })] });
  near(r.file, 0.22566032);
  near(r.order, 1.57962224);
  assert.equal(r.provisional, true);
});

test('сумма измеренных рамок пяти групп с двумя дополнительными растрами и без них', () => {
  const groups = [item(400, 200, 2, { placed: 2 }), item(297, 210, 2, { placed: 2 }), item(300, 200)];
  near(estimate({ items: groups }).file, 0.34474);
  const withPrints = estimate({ items: [...groups, item(620.0998, 1220.1336), item(620.1844, 1220.1336)] });
  near(withPrints.file, 0.34474 + 1240.2842 * 1220.1336 / 1e6);
  const examples = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/references/method-selection-example.md', import.meta.url), 'utf8');
  assert.ok(examples.includes('0,34474 м²'), 'Добавьте пример с внешней рамкой PowerClip');
});

test('пропуск тиража даёт только предварительный комплект, даже при известном placed', () => {
  for (const row of [item(200, 100), sticker(50, 40, 1), block(200, 100)]) {
    for (const placed of [1, 3]) {
      const { quantity, ...unknown } = { ...row, placed };
      const assumed = estimate({ items: [unknown] });
      const confirmed = estimate({ items: [{ ...unknown, quantity: placed }] });
      near(assumed.order, confirmed.order);
      assert.equal(assumed.rows[0].quantityAssumed, true);
      assert.equal(assumed.provisional, true);
      assert.equal(confirmed.rows[0].quantityAssumed, false);
      assert.equal(confirmed.provisional, false);
    }
  }
});

test('регулярная раскладка на своей странице без меток, три повтора целого листа', () => {
  const file = new URL('../.agents/skills/coreldraw-order-estimate/references/repeat-block.json', import.meta.url);
  const r = estimate(JSON.parse(readFileSync(file, 'utf8')));
  assert.equal(r.rows[0].method, 'страница');
  near(r.rows[0].productsArea, 0.25);
  near(r.rows[0].printArea, 0.5);
  near(r.file, 0.5);
  near(r.order, 1.5);
  assert.equal(r.provisional, false);
});

test('вне страницы достаточно доказательства общей печати, сомнение останавливает расчёт', () => {
  const run = layout => estimate({ items: [{ ...block(470, 270), layout }] });
  const r = run({ preparedPage: false, jointPrint: true });
  assert.equal(r.rows[0].method, 'общий прямоугольник');
  assert.equal(run({ preparedPage: false, sharedFrame: true }).rows[0].method, 'общий прямоугольник');
  assert.equal(run({ preparedPage: true, sharedMarks: true }).rows[0].method, 'страница');
  near(r.order, 0.1269);
  for (const layout of [{ preparedPage: true }, { preparedPage: false, regular: true },
    { sharedMarks: true }, { preparedPage: true, sharedMarks: true, independent: true },
    { preparedPage: 'нет', sharedMarks: true }]) {
    assert.throws(() => run(layout), /Невыясненное/);
  }
});

test('содержимое блока нельзя повторить отдельной строкой или внутри другого блока', () => {
  const product = { id: 'серия-1', width: 20, height: 20, placed: 10 };
  const sheet = { ...block(200, 100), products: [product] };
  const separate = item(20, 20, 10, { id: product.id });
  for (const items of [[sheet, separate], [separate, sheet], [sheet, sheet],
    [sheet, item(20, 20)], [block(200, 100), item(20, 20)], [{ ...sheet, products: [product, product] }],
    [{ ...sheet, products: [{ ...product, quantity: 10 }] }],
    [{ ...sheet, products: [{ ...product, placed: 0 }] }],
    [{ ...separate, products: [product] }]]) {
    assert.throws(() => estimate({ items }));
  }
  near(estimate({ items: [sheet, { ...separate, id: 'другая серия' }] }).order, 0.024);
});

test('совпадающие материалы объединяются, исходные названия сохраняются, подвиды остаются', () => {
  const names = ['матовая плёнка', ' МАТОВАЯ   ПЛЕНКА ', 'бумага 120', 'бумага 200'];
  const r = estimate({ items: names.map(material => item(200, 100, 1, { material })) });
  assert.equal(r.groups.length, 3);
  near(r.groups[0].area, 0.04);
  assert.deepEqual(r.rows.map(row => row.material), names);
});

const pair = {
  items: [block(200, 100)],
  assignment: [item(200, 100, 1, { cut: 'да', material: ' ПЛЕНКА ' })],
  compositionConfirmed: true,
};

test('нулевое расхождение без подтверждения состава или с конфликтом не разрешает приёмку', () => {
  assert.equal(estimate(pair).comparison.action, 'Принять раскладки');
  for (const changes of [{ compositionConfirmed: undefined }, { compositionConfirmed: false },
    ...[{ material: 'бумага' }, { cut: 'нет' }, { cut: undefined }, { quantity: undefined },
      { material: undefined }].map(p => ({ assignment: [{ ...pair.assignment[0], ...p }] }))]) {
    const r = estimate({ ...pair, ...changes });
    near(r.comparison.percent, 0);
    assert.equal(r.comparison.action, 'Невыясненное');
    assert.equal(r.provisional, true);
    assert.ok(r.comparison.reasons.length);
  }
});

test('компенсация отклонений по двум частям не скрывается равенством итогов', () => {
  const a = (part, w) => ({ ...block(w, 1000), part });
  const data = { items: [a('Б', 700), a('А', 300)], assignment: [a('А', 600), a('Б', 400)],
    compositionConfirmed: true };
  const r = estimate(data);
  near(r.comparison.percent, 0);
  assert.equal(r.comparison.action, 'Невыясненное');
  assert.equal(r.provisional, true);
  assert.equal(estimate({ ...data, items: [a('Б', 400), a('А', 600)] }).provisional, false);
  assert.equal(estimate({ ...data, items: [a('Б', 466), a('А', 534)] }).comparison.action, 'Невыясненное');
  assert.equal(estimate({ ...data, items: [a('Б', 450), a('А', 550)] }).comparison.action, 'Перепроверить');
  const unlinked = [block(600, 1000), block(400, 1000)];
  assert.equal(estimate({ items: unlinked, assignment: unlinked, compositionConfirmed: true }).provisional, true);
});

test('при пустом задании нет процента и разрешения принять раскладку', () => {
  const r = estimate({ ...pair, assignment: [] });
  assert.equal(r.comparison.percent, null);
  assert.equal(r.comparison.action, 'Невыясненное');
  assert.equal(r.provisional, true);
});

test('равная площадь не снимает конфликт между 104 размещёнными наклейками и заказом на 100', () => {
  const compare = placed => estimate({
    items: [{ ...block(1100, 275), products: [{ id: 'А', width: 50, height: 50, placed }] }],
    assignment: [sticker(50, 50, 100)], compositionConfirmed: true,
  });
  const mismatch = compare(104);
  near(mismatch.comparison.percent, 0);
  assert.equal(mismatch.comparison.action, 'Невыясненное');
  assert.equal(mismatch.provisional, true);
  assert.equal(compare(100).comparison.action, 'Принять раскладки');
});

test('две серии задания связаны с одним неделимым блоком, два листа в файле и шесть в заказе', () => {
  const part = 'совместная печать';
  const sheet = { ...block(100, 100), part, placed: 2, quantity: 6, products: [
    { id: 'малые', width: 20, height: 45, placed: 8 },
    { id: 'большие', width: 45, height: 45, placed: 4 },
  ] };
  const assignment = [{ ...sticker(20, 45, 24), part }, { ...sticker(45, 45, 12), part }];
  const r = estimate({ items: [sheet], assignment, compositionConfirmed: true });
  near(r.rows[0].productsArea, 0.0153);
  near(r.rows[0].printArea, 0.02);
  near(r.file, 0.02);
  near(r.order, 0.06);
  near(r.comparison.base, 0.06);
  assert.equal(r.comparison.action, 'Принять раскладки');
  assert.equal(r.provisional, false);
});
