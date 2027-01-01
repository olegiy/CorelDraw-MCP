import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,readFile,writeFile,mkdir,readdir,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { calculatePrice } from '../tools/print-hub/bridge/pricing.mjs';
import { publishLight,history,renderReport } from '../tools/print-hub/bridge/reports.mjs';
import { exportOrders,hasRuntime,runtime } from '../.agents/skills/coreldraw-order-estimate/scripts/export.mjs';

const price=(rate=500)=>({version:'Тариф '+rate,unit:'RUB/m2',rates:[{material:'Матовая',cut:'нет',rate}]});
function sample(path='C:\\test.cdr', sha='a'.repeat(64)) {
  const snapshot={path,source_sha256:sha,pages:[{page_index:1,width_mm:1200,height_mm:2000}],
    items:[{ref:'td:1',page_index:1,bounds_mm:{x0:0,y0:0,x1:1200,y1:2000}}]};
  const position={binding:{orderId:'order',revision:1,sha256:sha,fileIndex:0,pageIndex:1,positionId:'1'},
    method:'single',widthMm:1200,heightMm:2000,quantity:1,material:'Матовая',cut:'no',
    fileName:'test.cdr',reason:'Единственный макет',roles:[{role:'product',ref:'td:1'}],rules:[{number:3}],issues:[]};
  const decision={orderId:'order',revision:1,positions:[position],versions:[],answers:[]};
  return {snapshot,decision,position};
}
const calc=(s,pr=price(),approved=true,date)=>calculatePrice(s.decision,[s.snapshot],pr,approved,date);

test('2,4 м² по ставке 500 и 600, подтверждение и отсутствующий тариф',()=>{
  const s=sample();
  assert.equal(calc(s).total,1200);
  assert.equal(calc(s,price(600)).total,1440);
  assert.equal(calc(s,price(),false).total,null);
  assert.equal(calc(s,{...price(),rates:[{material:'Холст',cut:'нет',rate:1}]}).total,null);
  assert.throws(()=>calc(s,{...price(),minimum:100}),/прайс/i);
  assert.throws(()=>calc(s,{...price(),rates:[...price().rates,{material:' матовая ',cut:'нет',rate:1}]}),/повтор/i);
  s.position.issues.push({message:'Нужен ответ.'});
  assert.equal(calc(s).total,null);
});
test('блок без припуска и наклейка с одним припуском',()=>{
  const s=sample();
  s.position.method='page';
  s.position.isSticker=true;
  s.position.cut='yes';
  const p={...price(),rates:[{material:'Матовая',cut:'да',rate:500}]};
  assert.equal(calc(s,p).files[0].positions[0].allowance_mm,0);
  s.position.method='single';
  assert.equal(calc(s,p).files[0].positions[0].allowance_mm,5);
});
test('связанное задание исключается, печатная версия учитывается однократно',()=>{
  const s=sample();
  s.position.versionRole='print';
  const source={...s.position,binding:{...s.position.binding,positionId:'assignment'},versionRole:'assignment'};
  s.decision.positions.push(source);
  s.decision.versions=[{comparison:{action:'Принять раскладки'},sourceBinding:source.binding,printBinding:s.position.binding}];
  const result=calc(s);
  assert.equal(result.total,1200);
  assert.equal(result.assignment.length,1);
});
test('публикация атомарна, повтор использует версию, смена прайса добавляет историю',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'print-hub-reports-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const s=sample();
  const a=await publishLight(calc(s),dir);
  const retry=await publishLight(calc(s,price(),true,'2030-01-01'),dir);
  assert.equal(retry.directory,a.directory);
  const b=await publishLight(calc(s,price(600)),dir);
  assert.notEqual(a.directory,b.directory);
  assert.equal((await history(dir)).length,2);
  assert.deepEqual((await readdir(a.directory)).sort(),['Расчёт.html','Расчёт.json']);
  assert(!renderReport({...a.report,issues:['<script>']}).includes('<script>'));
  await writeFile(join(a.directory,'Расчёт.html'),'битый отчёт');
  await assert.rejects(publishLight(calc(s),dir),/поврежден/);
  assert.equal(await readFile(join(a.directory,'Расчёт.html'),'utf8'),'битый отчёт');
});
test('сохранённый расчёт выгружается существующим экспортёром в Excel с копиями',{skip:!hasRuntime},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'print-hub-book-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const data=Buffer.from('Собственный тестовый CDR');
  const path=join(dir,'пример.cdr');
  await writeFile(path,data);
  const s=sample(path,createHash('sha256').update(data).digest('hex'));
  s.position.widthMm=485.76659732611927;
  s.position.heightMm=193.0828250600528;
  const report=calc(s);
  assert.equal(report.area,s.position.widthMm*s.position.heightMm/1e6);
  assert.match(renderReport(report),/485,8 × 193,1/u);
  assert.match(renderReport(report),/0,09379 м²/u);
  assert.doesNotMatch(renderReport({...report,reportVersion:2}),/Габариты, мм/u);
  const target=join(dir,'выгрузка');
  await exportOrders(report.exportInput,target);
  const zip=await createRequire(join(runtime,'package.json'))('jszip').loadAsync(await readFile(join(target,'Сводный расчёт.xlsx')));
  const sheet=await zip.file('xl/worksheets/sheet2.xml').async('string');
  const styles=await zip.file('xl/styles.xml').async('string');
  assert.match(sheet,/sqref="H6:J6"/u);
  assert.match(sheet,/sqref="M6:O6"/u);
  assert.match(styles,/<(?:\w+:)?dxf>\s*<(?:\w+:)?numFmt\b[^>]*formatCode="0\.00000"/u);
  assert.match(sheet,/485\.766597326119/u);
  assert.match(sheet,/\(H6\+J6\)\*\(I6\+J6\)/u);
  assert.equal(await readFile(path,'utf8'),data.toString('utf8'));
});
