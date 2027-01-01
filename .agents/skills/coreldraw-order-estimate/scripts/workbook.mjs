// Standalone builder, executed with the bundled spreadsheet runtime in a fresh directory.
import { readFile } from 'node:fs/promises';
import { Workbook, SpreadsheetFile, FileBlob } from '@oai/artifact-tool';

const { orders, prices, previews = {}, symbol } = JSON.parse(await readFile('input.json', 'utf8'));
const wb = Workbook.create({ defaultFont: 'Helvetica Neue' });
const [summary, positions, materials, cutting, review, rates] =
  ['Заказы','Позиции','Материалы','Резка','Невыясненное','Прайс'].map(name => wb.worksheets.add(name));
const sources = orders.flatMap(({ dir, report, files }) => files.map(file =>
  ({ dir, order: report.name, file })));
const records = sources.flatMap(source => source.file.items.map(row => ({ ...source, row })));
const last = 5 + records.length;
const col = index => String.fromCharCode(66 + index);
const money = '#,##0.00';
const key = s => s?.trim().toLowerCase().replaceAll('ё','е').replace(/\s+/gu,' ');
const materialNames = new Map();
for (const name of [...records.map(r => r.row.material), ...prices.map(p => p.material)])
  if (name && !materialNames.has(key(name))) materialNames.set(key(name), name);
const types = ['да','нет'];
const tariffs = [...materialNames.values()].flatMap(material => types.map(cut =>
  [material, cut, prices.find(p => key(p.material) === key(material) && p.cut === cut)?.rate ?? null]));
const safe = v => typeof v === 'string' && /^\s*[=+@-]/.test(v) ? "'" + v : v;
const range = (s, address) => s.getRange(address);
const set = (s, address, formula) => { range(s, address).formulas = [[formula]]; };
const links = [];
function link(s, cell, path, title) {
  const target = '.\\' + path.replaceAll('/','\\');
  const label = Array.from(title).slice(0,200).join('').replaceAll('"','""');
  const formula = `=HYPERLINK("${target}","${label}")`;
  set(s,cell,formula);
  range(s,cell).format.font.color = '#006F70';
  range(s,cell).format.font.underline = 'single';
  links.push({ sheet: s.name, cell, formula });
}
function fileLinks(s, n, {dir,order,file}, jsonColumn) {
  link(s,'B'+n,dir+'/Расчёт.html',order);
  link(s,'C'+n,dir+'/'+file.copy.cdr,file.source.original_name);
  link(s,jsonColumn+n,dir+'/'+file.copy.json,'JSON');
}
const format = (s, address, code) => {
  const block = range(s,address);
  block.setNumberFormat(code);
  block.format.horizontalAlignment = 'right';
};
function formatMeasurements(s, address) {
  const first = address.split(':')[0];
  const block = range(s,address);
  format(s,address,'[=0]0;0.000E+00');
  for (let exponent = 3; exponent >= -5; exponent--) {
    // At 9.9995 the fourth significant digit rounds into the next order of magnitude.
    const lower = `9.9995E${exponent - 1}`;
    const upper = `9.9995E${exponent}`;
    const numberFormat = exponent === 3 ? '0' : '0.'+'0'.repeat(3-exponent);
    block.conditionalFormats.addCustom(`=AND(ISNUMBER(${first}),ABS(${first})>=${lower},ABS(${first})<${upper})`,
      { numberFormat });
  }
}
function sheet(s, title, labels, widths, values) {
  const end = col(labels.length-1), bottom = 5 + values.length;
  s.showGridLines = false;
  const body = range(s, 'B2:' + end + (bottom+2));
  body.format.font = { name:'Helvetica Neue', size:10, color:'#173B45' };
  body.format.verticalAlignment = 'center';
  body.format.rowHeight = 22;
  range(s,'A1').format.columnWidth = 2;
  widths.forEach((width,i) => { range(s,col(i)+'5').format.columnWidth = width; });
  range(s,'B2').values = [[title]];
  range(s,'B2').format.font = { name:'Helvetica Neue',size:14,bold:true,color:'#123B43' };
  range(s,'B2:'+end+'2').format.borders = { bottom: {style:'thin', color:'#98BEB6'} };
  range(s,'B2').format.rowHeight = 28;
  range(s,'B3').values = [[s.name]];
  range(s,'B3').format.font.color = '#486A70';
  range(s,'B4').format.rowHeight = 9;
  const headers = range(s,'B5:'+end+'5');
  headers.values = [labels];
  headers.format.fill = '#DBEEE9';
  headers.format.font.bold = true;
  headers.format.wrapText = true;
  headers.format.rowHeight = 32;
  headers.format.horizontalAlignment = 'center';
  if (values.length) {
    range(s,'B6:'+end+bottom).values = values.map(row => row.map(safe));
    for (let r=7;r<=bottom;r+=2) range(s,'B'+r+':'+end+r).format.fill = '#F2F7F7';
  }
  if (bottom > 15 || labels.length > 10) s.freezePanes.freezeRows(5);
  return bottom;
}
function total(s, r, end, columns) {
  const band = range(s,'B'+r+':'+end+r);
  band.format.fill = '#CBE7DF';
  band.format.font.bold = true;
  range(s,'B'+r).values = [['Итого']];
  for (const c of columns) set(s,c+r,`=SUM(${c}6:${c}${r-1})`);
}
function states(s, address) {
  const block = range(s,address);
  for (const [label,fill,color] of [['Проверить','#FFF1D1','#865616'],['Невыясненное','#FFE5DC','#96391E'],['Рассчитано','#D9F0E2','#166342']])
    block.conditionalFormats.add('containsText',{text:label,format:{fill,font:{color}}});
}

const rateLabel = `Ставка, ${symbol}/м²`, priceLabel = `Стоимость, ${symbol}`;
const rateEnd = sheet(rates,'Ставки за печать',['Материал','Резка',rateLabel],[38,18,24],tariffs);
if (tariffs.length) {
  const cells = 'D6:D'+rateEnd;
  range(rates,cells).format.fill = '#FFF1C9';
  format(rates,cells,money);
}
range(rates,'B'+(rateEnd+2)).values = [['Введите ставку для известного материала и вида работы. Пустая ячейка означает, что цена не задана.']];

const withPreviews = records.some(({row})=>row.preview_png);
sheet(positions,'Расчёт по позициям',
  ['Заказ','Копия CDR','Стр.','Метод','Материал','Резка','Ширина, мм','Высота, мм','Припуск, мм','В файле, шт.','Тираж, шт.','В файле, м²','Оценка, м²','Спорно, м²','Статус',rateLabel,priceLabel,'Изделия в блоке, м²','Печать блока, м²','Данные'],
  [32,34,8,36,24,16,14,14,13,12,12,15,15,15,19,15,17,17,17,12],
  records.map(({row:r})=>[null,null,r.page,r.method,materialNames.get(key(r.material))??'Не указан',r.cut??'Не уточнена',
    r.width,r.height,r.allowance_mm,r.placed,r.quantity,null,null,null,r.status,null,null,r.products_area,null,null]));
if (withPreviews) {
  const header = range(positions,'A5');
  header.values = [['Превью']];
  header.format.columnWidthPx = 134;
  header.format.fill = '#DBEEE9';
  header.format.font.bold = true;
  header.format.horizontalAlignment = 'center';
}
range(positions,'B6:G'+last).format.wrapText = true;
range(positions,'B6:B'+last).format.rowHeight = 35;
for (const [i,{row}] of records.entries()) {
  const n = i+6;
  fileLinks(positions,n,records[i],'U');
  if (row.preview_png) {
    const preview = previews[records[i].dir+'/'+row.preview_png];
    if (!preview) throw Error('Для строки Excel отсутствует PNG.');
    const scale = Math.min(120/preview.width,70/preview.height,1);
    const widthPx = Math.max(1,Math.round(preview.width*scale));
    const heightPx = Math.max(1,Math.round(preview.height*scale));
    range(positions,'A'+n).format.rowHeightPx = 82;
    positions.images.add({
      dataUrl:'data:image/png;base64,'+preview.base64,
      alt:records[i].file.source.original_name+' — страница '+row.page+', позиция '+row.id,
      anchor:{from:{row:n-1,col:0,colOffsetPx:Math.floor((134-widthPx)/2),rowOffsetPx:Math.floor((82-heightPx)/2)},
        extent:{widthPx,heightPx}},
    });
  }
  set(positions,'M'+n,`=H${n}*I${n}*K${n}/1000000`);
  set(positions,'N'+n,`=(H${n}+J${n})*(I${n}+J${n})*IF(L${n}="",K${n},L${n})/1000000`);
  set(positions,'O'+n,`=IF(P${n}="Невыясненное",N${n},0)`);
  if (row.print_area !== null) set(positions,'T'+n,'=M'+n);
  const ix = tariffs.findIndex(([mat,c])=>key(mat)===key(row.material) && c===row.cut);
  if (ix >= 0 && row.status === 'Рассчитано') {
    const rate = `'Прайс'!$D$${ix+6}`;
    set(positions,'Q'+n,`=IF(AND(COUNT(${rate})=1,${rate}>=0),${rate},"")`);
    set(positions,'R'+n,`=IF(AND(COUNT(Q${n},L${n})=2,L${n}>=K${n}),N${n}*Q${n},"")`);
  }
}
formatMeasurements(positions,'H6:J'+last);
formatMeasurements(positions,'M6:O'+last);
format(positions,'Q6:R'+last,money);
formatMeasurements(positions,'S6:T'+last);
states(positions,'P6:P'+last);
range(positions,'B'+(last+2)).values = [['При пустом тираже в оценку входит один размещённый комплект. Для спорных позиций стоимость не начисляется.']];

const end = sheet(summary,'Площадь и стоимость заказов',
  ['Заказ','Файлов CDR','В файлах, м²','Оценка, м²','Из неё спорно, м²',priceLabel,'Статус','Данные'],
  [40,12,17,17,18,18,21,12],orders.map(({report:r})=>[null,r.files.length,null,null,null,null,r.status,null]));
link(summary,'B3','index.html','Открыть все заказы в браузере');
let first = 6;
for (const [i,order] of orders.entries()) {
  const n = 6+i;
  link(summary,'B'+n,order.dir+'/Расчёт.html',order.report.name);
  link(summary,'I'+n,order.dir+'/Расчёт.json','JSON');
  const stop = first + order.files.reduce((a,f)=>a+f.items.length,0)-1;
  for (const [out,source] of [['D','M'],['E','N'],['F','O']])
    set(summary,out+n,`=SUM('Позиции'!${source}${first}:${source}${stop})`);
  const costs = `'Позиции'!R${first}:R${stop}`;
  set(summary,'G'+n,`=IF(COUNT(${costs})=ROWS(${costs}),SUM(${costs}),"")`);
  first = stop+1;
}
total(summary,end+1,'I',['C','D','E','F']);
set(summary,'G'+(end+1),`=IF(COUNT(G6:G${end})=ROWS(G6:G${end}),SUM(G6:G${end}),"")`);
formatMeasurements(summary,'D6:F'+(end+1));
format(summary,'G6:G'+(end+1),money);
states(summary,'H6:H'+end);
range(summary,'B'+(end+3)).values = [['Спорные позиции уже входят в оценку. Стоимость появится после подтверждения всех позиций и ввода ставок.']];

function breakdown(s,title,header,src,names) {
  const stop = sheet(s,title,[header,'Позиций','В файлах, м²','Оценка, м²','Из неё спорно, м²'],[37,14,18,18,20],
    [...new Set(names)].map(name=>[name,null,null,null,null]));
  const keys = `'Позиции'!$${src}$6:$${src}$${last}`;
  for (let n=6;n<=stop;n++) {
    const criterion = `SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(B${n},"~","~~"),"*","~*"),"?","~?")`;
    set(s,'C'+n,`=COUNTIF(${keys},${criterion})`);
    for (const [c,from] of [['D','M'],['E','N'],['F','O']])
      set(s,c+n,`=SUMIF(${keys},${criterion},'Позиции'!${from}6:${from}${last})`);
  }
  total(s,stop+1,'F',['C','D','E','F']);
  formatMeasurements(s,'D6:F'+(stop+1));
}
breakdown(materials,'Расход по материалам','Материал','F',records.map(({row})=>materialNames.get(key(row.material))??'Не указан'));
breakdown(cutting,'Площадь по виду работ','Резка','G',records.map(({row})=>row.cut??'Не уточнена'));
const issues = sources.flatMap(source=>source.file.questions.map(question=>({source,question})));
const bottom = sheet(review,'Что нужно уточнить',['Заказ','Копия CDR','Вопрос','Данные'],[35,36,75,12],
  issues.length ? issues.map(({question})=>[null,null,question,null]) : [['Нет открытых вопросов',null,null,null]]);
range(review,'B6:D'+bottom).format.wrapText = true;
range(review,'B6:B'+bottom).format.rowHeight = 34;
if (issues.length) {
  const table = review.tables.add('B5:E'+bottom,true,'OrderQuestions');
  table.showFilterButton = true;
  issues.forEach(({source},i)=>fileLinks(review,i+6,source,'E'));
}

wb.recalculate();
const out = await SpreadsheetFile.exportXlsx(wb);
await out.save('report.xlsx');
const reopened = await SpreadsheetFile.importXlsx(await FileBlob.load('report.xlsx'));
for (const {sheet,cell,formula} of links) {
  if (reopened.worksheets.getItem(sheet).getRange(cell).formulas[0][0] !== formula)
    throw Error('Не сохранилась ссылка на листе «'+sheet+'» в '+cell);
}
for (const [i,{report}] of orders.entries()) {
  const price = reopened.worksheets.getItem('Заказы').getRange('G'+(i+6)).values[0][0];
  const expected = report.totals.price;
  if (expected == null ? price != null && price !== '' : typeof price !== 'number' || Math.abs(price-expected)>1e-6)
    throw Error('Стоимость в Excel не совпадает с JSON для заказа '+(i+1));
}
const errors = await reopened.inspect({kind:'match',searchTerm:'#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A|#NUM!|#NULL!|#SPILL!|#CALC!',
  options:{useRegex:true,maxResults:10}});
if (/"kind":"match"/.test(errors.ndjson)) throw Error('Ошибка формулы Excel.');
const expected = orders.reduce((acc,o)=>acc+o.report.totals.preliminary_area,0);
for (const name of ['Заказы','Материалы','Резка']) {
  const s = reopened.worksheets.getItem(name);
  const row = s.getUsedRange().values.find(r=>r.includes('Итого'));
  const check = row?.[row.indexOf('Итого')+3];
  if (typeof check !== 'number' || Math.abs(check-expected)>1e-8*Math.max(1,expected))
    throw Error('Итог листа «'+name+'» не совпадает с JSON. Получено '+check+', ожидалось '+expected);
}
