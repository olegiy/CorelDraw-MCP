import { z } from 'zod';
import { manifest, calculateFile, summarize, keyFor } from '../../../.agents/skills/coreldraw-order-estimate/scripts/report-model.mjs';
import { currencies, defaultCurrency } from '../../../.agents/skills/coreldraw-order-estimate/scripts/currency.mjs';

const tariff = z.strictObject({
  version:z.string().trim().min(1).max(120), unit:z.enum(currencies.map(({code})=>code+'/m2')),
  rates:z.array(z.strictObject({material:z.string().trim().min(1), cut:z.enum(['да','нет']),
    rate:z.number().nonnegative()})).min(1),
});
const cut = value => value === 'yes' ? 'да' : value === 'no' ? 'нет' : null;
export const rulesVersion = '1.0';

export function rateKeys(decision) {
  const keys = new Map();
  for (const p of decision.positions) {
    if (p.versionRole === 'assignment' || !p.method || !p.widthMm || !p.heightMm || !p.material || !cut(p.cut)) continue;
    const row = {material:p.material,cut:cut(p.cut)};
    const key = keyFor(row);
    if (!keys.has(key)) keys.set(key,row);
  }
  return [...keys.values()];
}

export function calculatePrice(decision, snapshots, priceList, approved, generatedAt = new Date().toISOString()) {
  const price = tariff.safeParse(priceList);
  if (!price.success) throw Error('Проверьте прайс. Нужны версия, поддерживаемая валюта и ставки за м² по материалу и резке.');
  const {version, unit, rates:prices} = price.data;
  const currency = unit.slice(0,3);
  const denomination = currency === defaultCurrency ? {} : {currency};
  const rates = new Map(prices.map(row => [keyFor(row),row.rate]));
  if (rates.size !== prices.length) throw Error('В прайсе повторяется ставка для материала и резки.');
  const order = { name: snapshots[0].path.split(/[\\/]/u).at(-1), customer:'Не указан' };
  const groups = snapshots.map(() => []);
  const issues = [];
  if (!approved) issues.push('Подтвердите проверку разбора заказа.');
  const preceding = decision.positions.filter(p => p.versionRole === 'assignment').map(p => p.binding);
  const known = new Set();
  for (const p of decision.positions) {
    const b = p.binding;
    const source = snapshots[b.fileIndex];
    if (!source || b.orderId !== decision.orderId || b.revision !== decision.revision ||
        b.sha256 !== source.source_sha256 || !source.pages.some(page => page.page_index === b.pageIndex) ||
        known.has(b.positionId)) throw Error('Позиция не соответствует снимку или повторяется.');
    known.add(b.positionId);
    if (p.versionRole === 'assignment') {
      if (!decision.versions.some(v => v.comparison?.action === 'Принять раскладки' &&
          v.sourceBinding?.positionId === b.positionId &&
          decision.positions.some(print => print.versionRole === 'print' && print.binding.positionId === v.printBinding?.positionId)))
        throw Error('Задание не связано с проверенной печатной версией.');
      continue;
    }
    const tag = p.fileName + ', стр. ' + b.pageIndex + ', позиция ' + b.positionId;
    for (const issue of p.issues) issues.push(tag + ' — ' + issue.message);
    if (!p.method || !p.widthMm || !p.heightMm) continue;
    const block = p.method === 'page' || p.method === 'bounds';
    const refs = p.roles.filter(role => role.role === 'product').map(role => role.ref);
    const snapshotRefs = [...refs,...(block ? p.roles.filter(role=>role.role === 'mark' &&
      source.items.some(item=>item.ref === role.ref && item.page_index === b.pageIndex && item.parent === null))
      .map(role=>role.ref) : [])];
    let bounds_mm;
    if (source.backend === 'vgcore' && snapshotRefs.length) {
      const page = source.pages.find(page => page.page_index === b.pageIndex);
      const bounds = snapshotRefs.map(ref => source.items.find(item => item.ref === ref && item.page_index === b.pageIndex)?.bounds_mm);
      if (p.method === 'page') {
        bounds_mm = {x0:0,y0:0,x1:page.width_mm,y1:page.height_mm};
      } else if (bounds.every(Boolean)) {
        bounds_mm = bounds.reduce((a,b) => ({
          x0:Math.min(a.x0,b.x0),y0:Math.min(a.y0,b.y0),x1:Math.max(a.x1,b.x1),y1:Math.max(a.y1,b.y1),
        }));
      }
    }
    const products = block ? refs.map(ref => {
      const item = source.items.find(item => item.ref === ref && item.page_index === b.pageIndex);
      if (!item?.bounds_mm) throw Error('Габариты изделий блока отсутствуют в снимке.');
      const {x0,y0,x1,y1} = item.bounds_mm;
      return {id:b.positionId+'/'+ref,width:x1-x0,height:y1-y0,placed:1};
    }) : undefined;
    if (block && !products.length) throw Error('Уточните состав печатного блока.');
    const row = { id:b.positionId, page:b.pageIndex, kind:block ? 'блок' : p.isSticker && p.cut === 'yes' ? 'наклейка' : 'изделие',
      width:p.widthMm,height:p.heightMm,quantity:p.quantity,material:p.material,cut:cut(p.cut),method:p.method,
      evidence:p.reason,rules:p.rules.map(rule=>rule.number),
      refs:snapshotRefs,...(bounds_mm && {bounds_mm}),
      quantity_source:p.quantitySource,review:p.issues.length ? p.issues.map(i=>i.message).join(' ').slice(0,2000) : null,
      ...(block && { layout:{preparedPage:p.method==='page',jointPrint:true},products }) };
    if (p.material && p.cut && !rates.has(keyFor(row))) issues.push(tag+' — отсутствует ставка для '+p.material+' ('+row.cut+').');
    groups[b.fileIndex].push(row);
  }
  const input = {orders:[{...order,files:snapshots.flatMap((source,i) => groups[i].length ? [{
    path:source.path,sha256:source.source_sha256,pages:source.pages,items:groups[i],
    warnings:source.warnings,analysis_jobs:source.analysis_jobs,
  }] : [])}],prices,...denomination};
  const parsed = input.orders[0].files.length ? manifest.parse(input) : null;
  const reports = parsed?.orders[0].files.map(file => calculateFile(file,order,rates,generatedAt,currency)) ?? [];
  const summary = reports.length ? summarize(reports.map((file,i)=>({...file,copy:{cdr:'source-'+i,json:'data-'+i}}))) : null;
  const total = approved && !issues.length ? summary?.totals.price ?? null : null;
  const files = reports.map(f => ({source:f.source,positions:f.items.map(row => ({...row,
    price:approved ? row.price : null})),questions:f.questions,warnings:f.warnings}));
  return {reportVersion:3,orderId:decision.orderId,revision:decision.revision,generatedAt,
    rulesVersion:decision.rulesVersion ?? rulesVersion,priceVersion:version,...denomination,
    approved,total,area:summary?.totals.confirmed_order_area ?? null,preliminaryArea:summary?.totals.preliminary_area ?? null,
    issues:[...new Set(issues)],files,assignment:preceding.map(b=>({binding:b,path:snapshots[b.fileIndex].path})),
    versions:decision.versions,answers:decision.answers,priceList:price.data,
    exportInput:total === null ? null : {
      ...parsed,orders:parsed.orders.map(order=>({...order,name:version+' — '+order.name})),
    } };
}
