import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { hasRuntime } from '../.agents/skills/coreldraw-order-estimate/scripts/export.mjs';

const bridge = script => fileURLToPath(new URL('../tools/print-hub/bridge/'+script,import.meta.url));
function call(script,data) {
  const sub = spawnSync(process.execPath,[bridge(script)],{
    shell:false,encoding:'utf8',input:JSON.stringify(data)+'\n',timeout:30000,
  });
  assert.equal(sub.status,0,sub.stderr);
  return JSON.parse(sub.stdout);
}

function fixture(t, parent, orderId='flow-test') {
  const directory=parent ?? mkdtempSync(join(tmpdir(),'print-hub-flow-'));
  if (!parent) t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const requestId='a'.repeat(32), revision=1;
  const source=join(directory,orderId+'-Контрольный.cdr');
  const bytes='Собственный тестовый оригинал';
  writeFileSync(source,bytes);
  const sha=createHash('sha256').update(bytes).digest('hex');
  const folder=join(directory,'analysis',orderId,requestId,'snapshots');
  mkdirSync(folder,{recursive:true});
  const snapshotPath=join(folder,'cdr-1.json');
  const snapshot={path:source,source_sha256:sha,total_pages:1,
    pages:[{page_index:1,width_mm:1200,height_mm:2000}],
    items:[{ref:'td:1',parent:null,page_index:1,type:'rect',visible:true,printable:true,layer:'Печать',
      bounds_mm:{x0:0,y0:0,x1:1200,y1:2000}}], warnings:[], version_candidates:[]};
  writeFileSync(snapshotPath,JSON.stringify(snapshot));
  const pricePath=join(directory,'price.json');
  writeFileSync(pricePath,JSON.stringify({version:'Тест',unit:'RUB/m2',rates:[{material:'Матовая плёнка',cut:'нет',rate:500}]}));
  const base={version:1,orderId,revision};
  const analysis={requestId,files:[{sourceSha256:sha}]};
  const order={orderId,revision,paths:[source],analysis};
  return {directory,source,bytes,snapshotPath,
    decide:(answers=[])=>call('decision-main.mjs',{...base,requestId,sources:[{path:source,snapshotPath,sha256:sha}],
      answers,versionAnswers:[]}),
    store:decision=>writeFileSync(join(directory,orderId+'.json'),JSON.stringify({...order,decision})),
    price:(action,rest)=>call('pricing-main.mjs',{...base,queue:directory,pricePath,action,...rest})};
}

test('сквозной разбор, открытые вопросы, уточнение, стоимость и восстановление истории',t=>{
  const f=fixture(t);
  const draft=f.decide().decision;
  assert.equal(draft.questions,1);
  f.store(draft);
  const unconfirmed=f.price('calculate',{approved:false});
  assert.equal(unconfirmed.history[0].total,null);

  const revised=f.decide([{binding:draft.positions[0].binding,quantity:1,material:'Матовая плёнка',
    cut:'no',note:'Параметры контрольной позиции'}]).decision;
  assert.equal(revised.questions,0);
  f.store(revised);
  const confirmed=f.price('calculate',{approved:true});
  const report=confirmed.history[0];
  assert.equal(report.total,1200);
  assert.equal(f.price('history',{}).history[0].id,report.id);
  assert.equal(f.price('calculate',{approved:true}).history.length,2);
  assert.deepEqual(readdirSync(report.directory).sort(),['Расчёт.html','Расчёт.json']);
  if(hasRuntime) {
    const destination=join(f.directory,'комплект Excel');
    // This non-CDR fixture is sufficient for the snapshot-based calculation,
    // but the full export now requires a readable CDR for previews.
    assert(f.price('excel',{reportId:report.id,destination}).error);
  }
  assert.equal(readFileSync(f.source,'utf8'),f.bytes);
});

test('недоступный снимок и ошибка записи отчёта сохраняют исходник и черновик',t=>{
  const f=fixture(t);
  const draft=f.decide().decision;
  f.store(draft);
  writeFileSync(join(f.directory,'reports'),'Файл мешает созданию каталога.');
  assert(f.price('calculate',{approved:false}).error);
  assert.equal(readFileSync(join(f.directory,'reports'),'utf8'),'Файл мешает созданию каталога.');
  writeFileSync(f.snapshotPath,'{');
  assert(f.decide().error);
  assert.equal(readFileSync(f.source,'utf8'),f.bytes);
});

test('ручные ставки сохраняют валюту и дневные суммы отдельно по валютам',t=>{
  const euro=fixture(t);
  const ruble=fixture(t,euro.directory,'rub-order');
  for (const f of [euro,ruble]) {
    const before=f.decide().decision;
    f.store(f.decide([{binding:before.positions[0].binding,quantity:1,material:'Матовая плёнка',
      cut:'no',note:'Параметры контрольной позиции'}]).decision);
  }
  const rub=ruble.price('calculate',{approved:true});
  assert.equal(rub.history[0].currency,'RUB');
  assert.equal(rub.history[0].total,1200);
  const manual={version:'Ручные ставки',unit:'EUR/m2',rates:[{material:'Матовая плёнка',cut:'нет',rate:800}]};
  assert.match(euro.price('calculate',{priceList:manual,approved:true}).error,/или выберите прайс/u);
  assert.match(euro.price('calculate',{pricePath:undefined,priceList:{...manual,unit:'ABC/m2'},approved:true}).error,/валюта/u);

  const result=euro.price('calculate',{pricePath:undefined,priceList:manual,approved:true});
  assert.deepEqual(result.rateKeys,[{material:'Матовая плёнка',cut:'нет'}]);
  assert.equal(result.defaultCurrency,'RUB');
  for (const code of ['RUB','EUR','USD','AMD','AZN','BYN','KZT','KGS','MDL','TJS','TMT','UZS'])
    assert(result.currencies.some(currency=>currency.code===code),code);
  assert.equal(result.dailyByCurrency.RUB,1200);
  assert.equal(result.dailyByCurrency.EUR,1920);
  const saved=result.history.find(report=>report.id===result.calculatedReportId);
  assert.equal(saved.currency,'EUR');
  assert.equal(saved.total,1920);
  const report=JSON.parse(readFileSync(join(saved.directory,'Расчёт.json'),'utf8'));
  assert.equal(report.currency,'EUR');
  assert.equal(report.exportInput.currency,'EUR');
  assert.match(readFileSync(join(saved.directory,'Расчёт.html'),'utf8'),/Ставка, €\/м²/u);
  assert.equal(euro.price('history',{}).history[0].id,saved.id);
});
