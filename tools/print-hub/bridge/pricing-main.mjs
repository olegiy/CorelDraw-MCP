import { readFile,readdir,stat } from 'node:fs/promises';
import { join,dirname,isAbsolute } from 'node:path';
import { z } from 'zod';
import { calculatePrice } from './pricing.mjs';
import { history,publishLight } from './reports.mjs';
import { exportOrders } from '../../../.agents/skills/coreldraw-order-estimate/scripts/export.mjs';

const schema=z.strictObject({
  version:z.literal(1),orderId:z.string().regex(/^[A-Za-z0-9-]{1,64}$/),revision:z.number().int().positive(),
  queue:z.string(), action:z.enum(['history','calculate','excel','size']), pricePath:z.string().optional(),
  approved:z.boolean().default(false), reportId:z.string().regex(/^[a-f0-9]{64}$/).optional(), destination:z.string().optional(),
});
const read=async path=>JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/u,''));
const today=new Date().toDateString();
try {
  let input='';
  for await (const data of process.stdin) input+=data;
  const r=schema.parse(JSON.parse(input));
  if(!isAbsolute(r.queue)) throw Error('Каталог очереди недоступен.');
  const order=await read(join(r.queue,r.orderId+'.json'));
  if(order.orderId!==r.orderId || order.revision!==r.revision || !order.decision ||
    order.decision.revision!==r.revision || order.decision.orderId!==r.orderId)
    throw Error('Разбор заказа изменился. Откройте расчёт снова.');
  const root=join(r.queue,'reports',r.orderId);
  let result=null,bytes=null;
  if(r.action==='calculate') {
    if(!r.pricePath || !isAbsolute(r.pricePath)) throw Error('Выберите файл прайса JSON.');
    if(order.paths.length!==order.analysis?.files?.length) throw Error('У заказа нет полного комплекта снимков.');
    const snapshots=[];
    for(const [i,path] of order.paths.entries()) {
      if(!/^[a-f0-9]{32}$/.test(order.analysis.requestId)) throw Error('Неверная привязка снимка.');
      const expected=join(r.queue,'analysis',r.orderId,order.analysis.requestId,'snapshots','cdr-'+(i+1)+'.json');
      const snapshot=await read(expected);
      if(snapshot.path!==path || snapshot.source_sha256!==order.analysis.files[i].sourceSha256)
        throw Error('Снимок не соответствует сохранённой ревизии.');
      snapshots.push(snapshot);
    }
    const report=calculatePrice(order.decision,snapshots,await read(r.pricePath),r.approved);
    result=(await publishLight({...report,decisionSavedAt:order.decision.savedAt},root)).report;
  } else if(r.action==='excel' || r.action==='size') {
    if(!r.reportId) throw Error('Выберите сохранённую версию расчёта.');
    const report=await read(join(root,r.reportId,'Расчёт.json'));
    if(report.id!==r.reportId || report.orderId!==r.orderId || !report.exportInput)
      throw Error('Для Excel выберите версию с подтверждённой стоимостью.');
    if(r.action==='excel') {
      if(!r.destination || !isAbsolute(r.destination)) throw Error('Выберите папку для выгрузки.');
      const {renderFilePreviews}=await import('./preview.mjs');
      await exportOrders(report.exportInput,r.destination,{renderPreviews:renderFilePreviews});
    } else {
      bytes=0;
      for(const file of report.exportInput.orders[0].files) bytes+=(await stat(file.path)).size;
    }
  }
  let daily=0;
  for(const name of (await readdir(r.queue)).filter(name=>/^[A-Za-z0-9-]{1,64}\.json$/.test(name))) {
    const active=await read(join(r.queue,name)).catch(()=>null);
    if(!active?.decision || active.orderId!==name.slice(0,-5)) continue;
    const versions=await history(join(r.queue,'reports',active.orderId));
    for (const latest of versions) {
      if(latest.total==null || latest.revision!==active.revision || new Date(latest.generatedAt).toDateString()!==today) continue;
      const data=await read(join(latest.directory,'Расчёт.json'));
      if(data.decisionSavedAt!==active.decision.savedAt) continue;
      daily+=latest.total;
      break;
    }
  }
  process.stdout.write(JSON.stringify({version:1,orderId:r.orderId,revision:r.revision,history:await history(root),
    issues:result?.issues??[],bytes,daily,destination:r.action==='excel'?r.destination:null})+'\n');
} catch(error) {
  process.stdout.write(JSON.stringify({error:error.constructor===Error && !error.code ? error.message :
    'Не удалось прочитать прайс или отчёт. Проверьте формат и доступ к файлам.'})+'\n');
}
