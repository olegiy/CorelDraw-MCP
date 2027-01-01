import { createHash } from 'node:crypto';
import { mkdir,mkdtemp,writeFile,readFile,readdir,rename,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { currencySymbol, defaultCurrency } from '../../../.agents/skills/coreldraw-order-estimate/scripts/currency.mjs';
import { measurement } from '../../../.agents/skills/coreldraw-order-estimate/scripts/measurement-format.mjs';

const escape = value => String(value ?? '—').replace(/[&<>"']/g,char=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;',
})[char]);
const decimal = value => value == null ? '—' : new Intl.NumberFormat('ru-RU',{maximumFractionDigits:6}).format(value);

export function renderReport(report) {
  const currency = report.currency ?? defaultCurrency;
  const symbol = escape(currencySymbol(currency));
  // Keep the published HTML reproducible when verifying an older history entry.
  const showDimensions = report.reportVersion >= 3;
  const area = showDimensions ? measurement : decimal;
  const rows = report.files.flatMap(file=>file.positions.map(row=>[
    file.source.original_name,row.page,row.id,row.material,row.cut,row.quantity,
    ...(showDimensions ? [measurement(row.width)+' × '+measurement(row.height)] : []),
    area(row.area),decimal(row.rate),decimal(row.price),
  ]));
  return '<!doctype html><html lang="ru"><meta charset="utf-8"><title>Расчёт Print Hub</title>'+
    '<style>body{font:16px system-ui;max-width:1080px;margin:40px auto;padding:0 20px;color:#192746}'+
    'table{border-collapse:collapse;width:100%}td,th{padding:8px;border-bottom:1px solid #d3def0;text-align:left}th{background:#e8effb}</style>'+
    '<h1>Расчёт заказа</h1><p>Ревизия '+escape(report.revision)+' · Прайс '+escape(report.priceVersion)+
    ' · '+escape(report.generatedAt)+'</p><h2>'+ (report.total == null ? 'Стоимость требует проверки' : decimal(report.total)+' '+symbol)+
    '</h2><p>Площадь для расчёта · '+area(report.area)+' м². Предварительная площадь · '+area(report.preliminaryArea)+' м².</p>'+
    '<ul>'+report.issues.map(issue=>'<li>'+escape(issue)+'</li>').join('')+'</ul>'+
    '<table><thead><tr>'+['Источник','Страница','Позиция','Материал','Резка','Тираж',
      ...(showDimensions ? ['Габариты, мм'] : []),'Площадь, м²','Ставка, '+currencySymbol(currency)+'/м²','Сумма, '+currencySymbol(currency)]
      .map(value=>'<th>'+escape(value)+'</th>').join('')+'</tr></thead><tbody>'+
    rows.map(row=>'<tr>'+row.map(value=>'<td>'+escape(value)+'</td>').join('')+'</tr>').join('')+'</tbody></table>'+
    '<a href="Расчёт.json">Данные расчёта в JSON</a></html>';
}

export async function publishLight(report, root) {
  const {generatedAt, ...stable} = report;
  const id = createHash('sha256').update(JSON.stringify(stable)).digest('hex');
  const target = join(root,id);
  await mkdir(root,{recursive:true});
  async function existing() {
    try {
      const data=JSON.parse(await readFile(join(target,'Расчёт.json'),'utf8'));
      const {generatedAt: date, id: saved, ...rest}=data;
      if (saved !== id || JSON.stringify(rest)!==JSON.stringify(stable) ||
          await readFile(join(target,'Расчёт.html'),'utf8') !== renderReport(data)) throw Error('Сохранённая версия отчёта повреждена.');
      return data;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }
  const prior = await existing();
  if (prior) return {report:prior,directory:target};
  const staging = await mkdtemp(join(root,'.pending-'));
  const published = {id,...report};
  try {
    await writeFile(join(staging,'Расчёт.json'),JSON.stringify(published,null,2),{flag:'wx'});
    await writeFile(join(staging,'Расчёт.html'),renderReport(published),{flag:'wx'});
    try { await rename(staging,target); }
    catch (error) {
      const raced=await existing();
      if (raced) return {report:raced,directory:target};
      throw error;
    }
    return {report:published,directory:target};
  } finally { await rm(staging,{recursive:true,force:true}); }
}

export async function history(root) {
  const entries = await readdir(root).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
  const result=[];
  for(const id of entries.filter(name=>/^[a-f0-9]{64}$/.test(name))) {
    const directory=join(root,id);
    const report=JSON.parse(await readFile(join(directory,'Расчёт.json'),'utf8'));
    if(report.id!==id) throw Error('Сохранённая версия отчёта повреждена.');
    result.push({id,directory,generatedAt:report.generatedAt,revision:report.revision,priceVersion:report.priceVersion,
      currency:report.currency ?? defaultCurrency,total:report.total});
  }
  return result.sort((a,b)=>b.generatedAt.localeCompare(a.generatedAt));
}
