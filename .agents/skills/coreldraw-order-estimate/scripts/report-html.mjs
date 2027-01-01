import { sum } from './report-model.mjs';
import { currencySymbol } from './currency.mjs';
import { measurement } from './measurement-format.mjs';

const format = (n, digits) => n.toLocaleString('ru-RU', {
  minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false,
});
const esc = s => String(s).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const href = path => esc(path.split('/').map(encodeURIComponent).join('/'));
const link = (path, label) => `<a href="${href(path)}">${esc(label)}</a>`;
const tag = status => `<span class="tag ${status === 'Рассчитано' ? 'ok' : status === 'Проверить' ? 'check' : 'hold'}">${status}</span>`;
const area = n => `${measurement(n)} м²`;
const money = (n,currency) => n == null ? 'Не определена' : format(n, 2) + ' ' + currencySymbol(currency);
const list = rows => `<ul>${rows.map(s => `<li>${esc(s)}</li>`).join('')}</ul>`;

function shell(title, navigation, body) {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';img-src 'self' file:;base-uri 'none'">
  <title>${esc(title)}</title><style>
  *{box-sizing:border-box}body{margin:0;background:#f2f5f4;color:#15323a;font:16px/1.5 "Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
  main{max-width:1130px;margin:auto;padding:28px 24px 60px}nav,header,.line,.actions,.stats{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
  nav,header,.line{justify-content:space-between}nav{padding-bottom:18px;border-bottom:1px solid #c8d6d5}
  nav b{letter-spacing:.14em;font-size:12px;text-transform:uppercase}a{color:#006e63;text-underline-offset:4px;text-decoration-thickness:1px}
  a:hover{color:#19354b}h1,h2,p{margin:0}h1{font-size:clamp(26px,4vw,40px);line-height:1.15;letter-spacing:-.03em}
  h2{font-size:21px;overflow-wrap:anywhere}header{margin:32px 0 22px}.stats{background:#123a42;color:white;padding:22px 26px;border-radius:12px;gap:24px 48px}
  .stats small{display:block;color:#b8dcd8}.stats strong{font-size:23px;font-weight:600}.stats div:first-child strong{color:#9df4d7}
  article{background:#fff;border:1px solid #d5e0df;margin-top:20px;padding:22px 26px;border-radius:12px}
  .tag{font-size:13px;border-radius:5px;font-weight:600;padding:4px 10px;display:inline-block;white-space:nowrap}
  .check{color:#815000;background:#fff0c7}.hold{color:#99391e;background:#ffe5dc}.ok{color:#136848;background:#d6f3de}
  .actions,summary{font-size:14px;font-weight:600}.scroll{overflow-x:auto;margin:16px 0}
  table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:11px 9px;border-bottom:1px solid #dae4e3}
  th{color:#44626a;font-size:13px;background:#edf4f3}td.num,th.num{text-align:right;white-space:nowrap}
  td:first-child{font-weight:600}small,.muted{color:#536b72}.muted{margin:12px 0;font-size:14px}
  summary{cursor:pointer;color:#006e63}details{margin-top:14px}li+li{margin-top:6px}
  .review{border-left:4px solid #ce8b24;padding:10px 16px;background:#fffaed;margin-top:16px;font-size:14px}
  .review ul{margin:5px 0}ul,ol{padding-left:22px}p,li{overflow-wrap:anywhere}
  .diagram{display:flex;gap:22px;align-items:center;flex-wrap:wrap;margin:15px 0}svg{width:265px;height:144px;background:#f5f9f8;border-radius:6px}
  .preview{max-width:180px;max-height:160px;vertical-align:middle;border:1px solid #dae4e3;border-radius:4px}
  @media(max-width:640px){main{padding:16px 10px}article,.stats{padding:15px}th,td{padding:8px 6px}.stats{gap:12px 24px}.stats strong{font-size:19px}}
  @media print{body{background:white}main{padding:0}nav,.actions{display:none}article,tr{break-inside:avoid}.stats,.stats strong,.stats small{background:white!important;color:#15323a!important}.scroll{overflow:visible}table{font-size:10px}th,td{padding:5px}}
  </style></head><body><main><nav><b>Расчёт печати</b><div class="actions">${navigation}</div></nav>
  ${body}</main></body></html>`;
}
const stats = values => `<div class="stats">${values.map(([k,v])=>`<div><small>${k}</small><strong>${esc(v)}</strong></div>`).join('')}</div>`;
const table = (head, rows) => `<div class="scroll"><table><thead><tr>${head.map(h=>
  `<th class="${h.startsWith('#')?'num':''}">${h.replace(/^#/,'')}</th>`).join('')}</tr></thead>
  <tbody>${rows.map(row=>`<tr>${row.map((v,i)=>`<td class="${head[i].startsWith('#')?'num':''}">${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

export function indexHtml(batch) {
  const totals = batch.map(o => o.report.totals);
  return shell('Сводный расчёт', link('Сводный расчёт.xlsx', 'Открыть Excel') + link('Схема.json','Схема JSON'),
    `<header><h1>Заказы на печать</h1><span>${esc(batch[0].report.generated_at.slice(0,10))}</span></header>` +
    stats([['Предварительная площадь', area(sum(totals, 'preliminary_area'))],['В том числе спорные позиции',area(sum(totals,'unresolved_area'))],
      ['Файлов CDR',batch.flatMap(o=>o.files).length],['Заказов',batch.length]]) +
    `<article><h2>Расчёты по заказам</h2>` +
    table(['Заказ','#Файлов','#Площадь, м²','#Из неё спорно, м²','Статус','Данные'],batch.map(({dir,report:r})=>
      [link(dir+'/Расчёт.html',r.name), r.files.length,measurement(r.totals.preliminary_area),measurement(r.totals.unresolved_area),
       tag(r.status),link(dir+'/Расчёт.json','JSON')])) +
    `<p class="muted">Если тираж неизвестен, в оценку входит один размещённый комплект. Для подтверждённой стоимости нужны согласованные позиции и тарифы.</p></article>` +
    `<article><h2>Файлы для проверки</h2>` +
    table(['Копия CDR','Заказ','#Площадь, м²','Статус','Данные'],batch.flatMap(({dir,report,files})=>
      files.map(f=>[link(dir+'/'+f.copy.cdr,f.source.original_name),link(dir+'/Расчёт.html',report.name),
        measurement(f.totals.preliminary_area),tag(f.status),link(dir+'/'+f.copy.json,'JSON')]))) + '</article>');
}

function diagram(f, page) {
  const entries = f.items.map((row,i)=>({n:i+1,b:row.bounds_mm})).filter(({n,b})=>b && f.items[n-1].page===page.page_index);
  if (!entries.length) return '';
  const x = Math.min(...entries.map(e=>e.b.x0)), y = Math.max(...entries.map(e=>e.b.y1));
  const w = Math.max(...entries.map(e=>e.b.x1))-x, h = y-Math.min(...entries.map(e=>e.b.y0));
  const k = Math.min(241/w,120/h);
  if (!Number.isFinite(k)) return '';
  return `<div class="diagram"><svg viewBox="0 0 265 144" role="img" aria-label="Габариты позиций на странице ${page.page_index}">
    ${entries.map(({n,b})=>{
      const left = (265-w*k)/2+(b.x0-x)*k, top = (144-h*k)/2+(y-b.y1)*k;
      const width=(b.x1-b.x0)*k,height=(b.y1-b.y0)*k;
      return `<rect x="${left}" y="${top}" width="${width}" height="${height}" fill="#ceeae5" stroke="#258277"/>
      <text x="${left+width/2}" y="${top+height/2+4}" text-anchor="middle" fill="#123a42" font-size="12">${n}</text>`;
    }).join('')}</svg><p><b>Схема габаритов</b><br><small>Страница ${page.page_index}. Номера соответствуют строкам таблицы.</small></p></div>`;
}

function section(f) {
  const withPreviews = f.items.some(row => row.preview_png);
  return `<article><div class="line"><h2>${link(f.copy.cdr,f.source.original_name)}</h2>${tag(f.status)}</div>
  <p class="muted">${f.pages.map(p=>`Стр. ${p.page_index} — ${measurement(p.width_mm)} × ${measurement(p.height_mm)} мм`).join(' / ')}</p>
  <div class="actions">${link(f.copy.cdr,'Копия CDR')}${link(f.copy.json,'JSON файла')}</div>
  ${table(['№','Позиция','Материал','Резка','#Размер, мм','#Тираж','#Площадь, м²','#Стоимость','Статус',
    ...(withPreviews ? ['Превью'] : [])],f.items.map((r,i)=>
    [i+1,esc(r.method),esc(r.material??'Уточнить'),r.cut??'Уточнить',
     measurement(r.width)+' × '+measurement(r.height),r.quantity??`${r.placed}*`,measurement(r.area),
     esc(money(r.price,f.units.currency)),tag(r.status),
     ...(withPreviews ? [r.preview_png ?
       `<a href="${href(r.preview_png)}"><img class="preview" src="${href(r.preview_png)}" alt="Превью позиции ${i+1}"></a>` :
       '—'] : [])]))}
  <div class="line"><small>${f.items.some(r=>r.quantity===null)?'* По размещению в файле. Тираж не подтверждён.':''}</small>
  <b>${f.items.some(r=>r.quantity===null)?'Оценка по файлу':'По файлу за весь тираж'} — ${area(f.totals.preliminary_area)}</b></div>
  ${f.items.filter(r=>r.products_area!=null).map(r=>`<p>Площадь изделий / площадь печати — ${area(r.products_area)} / ${area(r.print_area)}</p>`).join('')}
  ${f.versions.map(v=>`<p>Страницы ${v.source_page} и ${v.print_page}. Общий растр ${v.same_bitmap?'подтверждён':'не подтверждён'}. Совпало контуров — ${v.contour_count}. Максимальное отклонение — ${measurement(v.max_deviation_mm)} мм.</p>`).join('')}
  ${f.comparison?`<p>Разница с заданием — ${area(f.comparison.delta)}${f.comparison.percent==null?'':' ('+format(f.comparison.percent,2)+' %)'}. Площадь задания в итог не прибавлена.</p>`:''}
  ${f.questions.length?`<div class="review"><b>Нужно уточнить</b>${list(f.questions)}</div>`:''}
  <details open><summary>Как получена площадь</summary>${f.pages.map(p=>diagram(f,p)).join('')}
  <ol>${f.items.map(r=>`<li>Стр. ${r.page}. ${esc(r.evidence)} <small>Правила ${r.rules.join(', ')}. ${esc(r.quantity_source ?? (r.quantity == null ? 'Тираж не указан' : 'Тираж из расчёта'))}</small>
    <br><small>(${measurement(r.width)} + ${measurement(r.allowance_mm)}) × (${measurement(r.height)} + ${measurement(r.allowance_mm)}) × ${r.quantity??r.placed} / 1 000 000 ≈ ${area(r.area)}</small></li>`).join('')}</ol></details>
  ${f.excluded_objects.length||f.warnings.length?`<details><summary>Исключения и ограничения</summary>${list([...f.excluded_objects.map(o=>o.reason),...f.warnings])}</details>`:''}
  </article>`;
}

export function orderHtml(report, files) {
  return shell(report.name, link('../index.html','Все заказы')+link('Расчёт.json','JSON заказа')+link('../Сводный расчёт.xlsx','Excel'),
    `<header><h1>${esc(report.name)}</h1>${tag(report.status)}</header>`+
    stats([['Предварительная площадь',area(report.totals.preliminary_area)],['Из неё спорно',area(report.totals.unresolved_area)],
      ['Стоимость',money(report.totals.price,report.units.currency)]])+files.map(section).join(''));
}
