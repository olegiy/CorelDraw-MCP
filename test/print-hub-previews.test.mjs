import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,posix } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { cropPosition,renderFilePreviews } from '../tools/print-hub/bridge/preview.mjs';
import { verifiedTraceDrawCli } from '../dist/cdr-analysis.js';
import { digest,exportOrders,hasRuntime } from '../.agents/skills/coreldraw-order-estimate/scripts/export.mjs';

const rect = (id,x0,y0,x1,y1) => ({
  id, name:null, visible:true, locked:false, opacity:1, shadow:null, transform:[1,0,0,1,0,0], fill:{fill:'solid'}, stroke:null,
  kind:{type:'rect', radius:0, rect:{x0,y0,x1,y1}},
});
const layer = (shapes, name='Печать') => ({ id:2, name, visible:true, printable:true, locked:false, shapes });
const page = layers => ({ id:1, name:'Проверка', size:{width:210,height:297}, layers });
const fixture = () => ({
  format_version:2, master:[layer([rect(9,0,0,20,20)])],
  pages:[page([layer([rect(3,10,20,70,100),rect(4,860,230,1235,730)])])],
});
test('превью выбирает позицию за страницей по ссылке с учётом мастер-объектов',()=>{
  const doc=fixture();
  const result=cropPosition(doc,{id:'spot',page:1,method:'independent',width:375,height:500,refs:['td:3']});
  const cropped=result.pages[0];
  assert.deepEqual(cropped.layers.flatMap(layer=>layer.shapes.map(shape=>shape.id)),[4]);
  const [a,,,d,x,y]=cropped.layers[0].shapes[0].transform;
  assert(860*a+x>0 && 1235*a+x<cropped.size.width);
  assert(230*d+y>0 && 730*d+y<cropped.size.height);
  assert.equal(doc.pages[0].layers[0].shapes.length,2);
  assert.deepEqual(doc.pages[0].layers[0].shapes[1].transform,[1,0,0,1,0,0]);
  assert.deepEqual(result.master,[]);
});

test('превью блока на странице сохраняет пропорции страницы и исключает чужие позиции',()=>{
  const result=cropPosition(fixture(),{id:'page',page:1,method:'page',width:210,height:297,refs:['td:2']});
  const cropped=result.pages[0];
  assert.deepEqual(cropped.layers.flatMap(layer=>layer.shapes.map(shape=>shape.id)),[3]);
  assert(Math.abs(cropped.size.width/cropped.size.height-210/297)<.01);
});

test('позиция с неверной ссылкой и неподтверждённым размером отклоняется',()=>{
  const row={id:'bad',page:1,method:'single',width:75,height:500,refs:['td:3']};
  assert.throws(()=>cropPosition(fixture(),row),/габарит/i);
  assert.throws(()=>cropPosition(fixture(),{...row,refs:['td:1']}),/ссылк/i);
  assert.throws(()=>cropPosition(fixture(),{...row,refs:[]}),/ссылк/i);
});

test('общий габарит блока включает выделенные метки, а не чужие макеты',()=>{
  const doc=fixture();
  doc.pages[0].layers.push({...layer([rect(5,850,220,855,225)],'Метки'),printable:false});
  const result=cropPosition(doc,{id:'block',page:1,method:'bounds',width:385,height:510,refs:['td:3','td:4']});
  assert.deepEqual(result.pages[0].layers.flatMap(layer=>layer.shapes.map(shape=>shape.id)),[4,5]);
  assert.equal(result.pages[0].layers[1].printable,true);
});

test('превью VGCore использует координаты позиции за страницей',()=>{
  const row = {page:1,method:'bounds',width:375,height:500,refs:['vg:42'],
    bounds_mm:{x0:860,y0:230,x1:1235,y1:730}};
  const scene = cropPosition(fixture(),row).pages[0];
  const [a,,,d,x,y] = scene.layers[0].shapes[1].transform;
  assert(Math.abs(860*a+x)<1e-8 && Math.abs(1235*a+x-scene.size.width)<1e-8);
  assert(Math.abs(230*d+y)<1e-8 && Math.abs(730*d+y-scene.size.height)<1e-8);
  assert.throws(()=>cropPosition(fixture(),{...row,bounds_mm:undefined}),/пересчитайте/i);
});

function unzip(book) {
  const entries = new Map();
  const end = book.lastIndexOf(Buffer.from([0x50,0x4b,0x05,0x06]));
  const count = book.readUInt16LE(end+10);
  let cursor = book.readUInt32LE(end+16);
  for (let i=0;i<count;i++) {
    assert.equal(book.readUInt32LE(cursor),0x02014b50);
    const method=book.readUInt16LE(cursor+10), length=book.readUInt32LE(cursor+20);
    const nameLength=book.readUInt16LE(cursor+28), extra=book.readUInt16LE(cursor+30);
    const comment=book.readUInt16LE(cursor+32), local=book.readUInt32LE(cursor+42);
    const name=book.toString('utf8',cursor+46,cursor+46+nameLength);
    const data=local+30+book.readUInt16LE(local+26)+book.readUInt16LE(local+28);
    const raw=book.subarray(data,data+length);
    entries.set(name,method===8 ? inflateRawSync(raw) : raw);
    cursor+=46+nameLength+extra+comment;
  }
  return entries;
}

const cliAvailable = process.platform==='win32' && existsSync(new URL('../tools/tracedraw/bin/tracedraw-cli.exe',import.meta.url));
test('реальный CDR даёт отдельные PNG, те же байты лежат в строках Excel',
  {skip:!hasRuntime || !cliAvailable}, async t=>{
    const directory=mkdtempSync(join(tmpdir(),'print-hub-preview-test-'));
    t.after(()=>rmSync(directory,{recursive:true,force:true}));
    const document=fixture();
    document.master=[];
    document.ids={next:10};
    document.title='Проверка';
    document.pages[0].layers[0].shapes[0].fill={fill:'solid',model:'rgb',r:1,g:0,b:0};
    document.pages[0].layers[0].shapes[1].fill={fill:'solid',model:'rgb',r:0,g:0,b:1};
    const cli=await verifiedTraceDrawCli();
    const cdr=join(directory,'контроль.cdr');
    const model=join(directory,'scene.tdraw');
    writeFileSync(model,JSON.stringify(document));
    execFileSync(cli,['convert',model,cdr],{windowsHide:true,env:{...process.env,TRACEDRAW_CDR_VERSION:'27'}});
    const hash=await digest(cdr);
    const items=[[60,80,1],[375,500,2]].map(([width,height,i])=>({
      id:'p'+i,kind:'изделие',page:1,method:'independent',evidence:'Контрольный прямоугольник',
      rules:[3],width,height,refs:['td:'+i],material:'Матовая',cut:'нет',quantity:1,
    }));
    const input={orders:[{name:'Контроль',customer:'Тест',files:[{path:cdr,sha256:hash,
      pages:[{page_index:1,width_mm:210,height_mm:297}],items}]}],prices:[{material:'Матовая',cut:'нет',rate:500}]};
    const dest=join(directory,'Комплект');
    await exportOrders(input,dest,{renderPreviews:renderFilePreviews});
    const folder=join(dest,readdirSync(dest,{withFileTypes:true}).find(entry=>entry.isDirectory()).name);
    const report=JSON.parse(readFileSync(join(folder,'Расчёт.json'),'utf8'));
    const detailed=JSON.parse(readFileSync(join(folder,report.files[0].json),'utf8'));
    const images=detailed.items.map(row=>readFileSync(join(folder,row.preview_png)));
    assert.equal(images.length,2);
    assert.notDeepEqual(images[0],images[1]);
    assert(images.every(image=>image.readUInt32BE(16)>=360 && image.readUInt32BE(20)>91));
    const html = readFileSync(join(folder,'Расчёт.html'),'utf8');
    assert.equal((html.match(/<img class="preview"/g) ?? []).length,2);
    assert.match(html,/2,40 ₽/u);
    assert.equal(await digest(join(folder,detailed.copy.cdr)),hash);
    assert.equal(await digest(cdr),hash);
    const zip=unzip(readFileSync(join(dest,'Сводный расчёт.xlsx')));
    const drawing=zip.get('xl/drawings/drawing1.xml').toString();
    const rels=zip.get('xl/drawings/_rels/drawing1.xml.rels').toString();
    const relations=new Map([...rels.matchAll(/<Relationship\b[^>]+>/g)].map(([tag])=>[
      /\bId="([^"]+)"/.exec(tag)?.[1],/\bTarget="([^"]+)"/.exec(tag)?.[1],
    ]));
    const anchors=[...drawing.matchAll(/<xdr:oneCellAnchor>([\s\S]*?)<\/xdr:oneCellAnchor>/g)];
    assert.equal(anchors.length,2);
    for (const [i,[,anchor]] of anchors.entries()) {
      assert.match(anchor,new RegExp('<xdr:row>'+ (i+5) +'</xdr:row>'));
      assert.match(anchor,/<xdr:col>0<\/xdr:col>/);
      const link=relations.get(/r:embed="([^"]+)"/.exec(anchor)[1]);
      const path=link.startsWith('/') ? link.slice(1) : posix.normalize(posix.join('xl/drawings',link));
      assert.deepEqual(zip.get(path),images[i]);
    }
  });
