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
  ['прозрачная плёнка, 104 контура', [block(1226, 290)], 0.35554],
  ['матовая плёнка, четыре экземпляра', [item(200, 355.556, 4)], 0.2844448],
  ['таблички и прямоугольник', [item(390, 120, 3, { placed: 3 }), item(428.625, 346.27)], 0.28881997875],
  ['флекс, 50 экземпляров уже размещены', [block(480.0762, 2250.0762)], 1.08020803180644],
  ['группа вне страницы', [block(450.346, 415.264)], 0.187012481344],
  ['холст без припуска', [item(300, 400)], 0.12],
  ['бумага по PowerClip', [item(400, 300)], 0.12],
  ['три страницы', [block(438.7218, 302.7215), block(467.8879, 776.2719), block(417.7779, 582.2219)], 0.73925819321472],
  ['разные тиражи', [item(210, 297, 10), item(210, 280), item(200, 200)], 0.7225],
  ['холст по внешней рамке', [item(800, 600)], 0.48],
  ['вылеты и две фасовки', [sticker(132, 22, 250), sticker(140, 14, 500)], 2.30225],
]) test(label, () => near(estimate({ items }).order, expected));

test('тираж в имени страницы и папки учитывается один раз', () => {
  const r = estimate({ items: [sticker(50, 40, 1000)] });
  near(r.file, 0.002);
  near(r.order, 2.475);
});

test('отдельные итоги по резке и материалу', () => {
  const r = estimate({ items: [item(290, 290), block(484.7251, 600.5517),
    item(200, 300, 1, { material: 'бумага' })] });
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
      const r = estimate({ items: [block(1000 + sign * difference, 1000)], assignment: [item(1000, 1000)] });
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

test('готовый блок выбирается до припуска отдельной наклейки', () => {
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
  assert.match(rules, /блок[\s\S]*раньше[\s\S]*наклейк|наклейк[\s\S]*раньше[\s\S]*блок/i);
  assert.match(example, /1226\s*[×x]\s*290/);
  assert.match(example, /0[,.]35554/);
  assert.match(example, /не складываем|не прибавляем/i);
});

test('заказ № 3: площадь изделий и общий габарит печати учитываются раздельно', () => {
  const skill = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/SKILL.md', import.meta.url), 'utf8');
  assert.ok(skill.includes('Площадь изделий / площадь печати'), 'В отчёте не закреплён порядок двух площадей');

  const products = estimate({ items: [
    item(300, 400, 60, { placed: 60 }),
    item(400, 500, 20, { placed: 20 }),
    item(200, 200, 20, { placed: 20 }),
  ] });
  const print = estimate({ items: [block(1000, 13000)] });
  near(products.file, 12);
  near(products.order, 12);
  near(print.order, 13);
});

test('площадь изделий и площадь печати используют выбранный метод блока', () => {
  const skill = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/SKILL.md', import.meta.url), 'utf8');
  const rules = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/references/rules.md', import.meta.url), 'utf8');
  const example = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/references/method-selection-example.md', import.meta.url), 'utf8');
  assert.match(skill, /площадь печати/i);
  assert.match(skill, /правил(?:а|о) 1[–-]2/i);
  assert.match(skill, /правил(?:а|о) 1[\s\S]*подготовленн(?:ой|ую) страниц[ы|у]/i);
  assert.match(skill, /правил(?:а|о) 2[\s\S]*общ(?:ий|его) ограничивающ(?:ий|его) прямоугольник/i);
  assert.match(skill, /Площадь изделий \/ площадь печати[\s\S]*без припуска/i);
  assert.match(rules, /правил(?:а|о) 1[\s\S]*подготовленн(?:ая|ую) страниц[аы|у][\s\S]*правил(?:а|о) 2[\s\S]*общ(?:ий|его) ограничивающ(?:ий|его) прямоугольник/i);
  assert.match(example, /104[\s\S]*0[,.]260[\s\S]*0[,.]35554/);
  assert.match(example, /12[,.]000[\s\S]*\/[\s\S]*13[,.]000/);
});

test('одна рамка с подписью «7 шт» означает семь экземпляров', () => {
  const r = estimate({ items: [item(400, 564.1508, 7, { cut: undefined })] });
  near(r.file, 0.22566032);
  near(r.order, 1.57962224);
  assert.equal(r.provisional, true);
});

test('пять групп: внешняя рамка вместо скрытого растра, крупные растры отдельно', () => {
  const groups = [item(400, 200, 2, { placed: 2 }), item(297, 210, 2, { placed: 2 }), item(300, 200)];
  near(estimate({ items: groups }).file, 0.34474);
  const withPrints = estimate({ items: [...groups, item(620.0998, 1220.1336), item(620.1844, 1220.1336)] });
  near(withPrints.file, 0.34474 + 1240.2842 * 1220.1336 / 1e6);
  const examples = readFileSync(new URL('../.agents/skills/coreldraw-order-estimate/references/method-selection-example.md', import.meta.url), 'utf8');
  assert.ok(examples.includes('0,34474 м²'), 'Добавьте пример с внешней рамкой PowerClip');
});
