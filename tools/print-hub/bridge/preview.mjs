import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { digest } from '../../../.agents/skills/coreldraw-order-estimate/scripts/export.mjs';
import { verifiedTraceDrawCli } from '../../../dist/cdr-analysis.js';
import { projectCdr } from '../../../dist/cdr-view.js';
import { measurement } from '../../../.agents/skills/coreldraw-order-estimate/scripts/measurement-format.mjs';
import { currencySymbol } from '../../../.agents/skills/coreldraw-order-estimate/scripts/currency.mjs';

const run = promisify(execFile);
const unzip = promisify(gunzip);
const modelLimit = 256 * 1024 * 1024;
const pngLimit = 4 * 1024 * 1024;
const pngSignature = '89504e470d0a1a0a';
const numbered = index => 'td:' + index;
const captionScript = fileURLToPath(new URL('./preview-caption.ps1',import.meta.url));

function isVgCore(row) { return row.refs.length > 0 && row.refs.every(ref => /^vg:[1-9]\d*$/u.test(ref)); }

function objectIndex(document) {
  const roots = new Map();
  let index = 0;
  function walk(object, page, layer, depth) {
    if (++index > 100000 || depth > 64 || !object?.kind) throw Error('Слишком сложная структура CDR для превью.');
    if (depth === 0) roots.set(numbered(index), { object,page,layer });
    const kind = object.kind;
    if (kind.type === 'group') {
      for (const child of kind.children ?? []) walk(child,page,layer,depth+1);
    }
    if (kind.type === 'clipframe') {
      walk(kind.frame,page,layer,depth+1);
      for (const child of kind.contents ?? []) walk(child,page,layer,depth+1);
    }
  }
  for (const layer of document.master) for (const object of layer.shapes) walk(object,null,layer,0);
  for (const [pageIndex,page] of document.pages.entries())
    for (const layer of page.layers) for (const object of layer.shapes) walk(object,pageIndex+1,layer,0);
  return roots;
}

function measuredBounds(scene, numberOfRoots) {
  let offset = 0;
  const bounds = [];
  do {
    // Reuse the same geometry projection as CDR analysis. Bitmap resources
    // are kept in the render scene, while geometry needs only their frames.
    const { result } = projectCdr({ ...scene, blobs:[] },
      { detail:'objects', page_index:1, include_hidden:true, offset, limit:100 });
    for (const item of result.items) {
      if (item.parent !== null) continue;
      if (!item.bounds_mm) throw Error('У объекта нет подтверждённых габаритов для превью.');
      bounds.push(item.bounds_mm);
    }
    offset = result.next_offset;
  } while (offset !== null && bounds.length < numberOfRoots);
  if (bounds.length !== numberOfRoots) throw Error('Не найдены габариты всех объектов позиции.');
  return bounds.reduce((a,b) => ({
    x0:Math.min(a.x0,b.x0), y0:Math.min(a.y0,b.y0), x1:Math.max(a.x1,b.x1), y1:Math.max(a.y1,b.y1),
  }));
}

export function createPositionCropper(document) {
  const index = objectIndex(document);
  return row => {
    const page = document.pages[row.page-1];
    if (!page || !Array.isArray(row.refs) || !row.refs.length || new Set(row.refs).size !== row.refs.length)
      throw Error('Для превью нужны уникальные ссылки на объекты позиции.');
    const vgcore = isVgCore(row);
    const layers = new Map();
    for (const ref of vgcore ? [] : row.refs) {
      const match = index.get(ref);
      if (!match || match.page !== row.page || !match.layer.visible || !match.object.visible)
        throw Error('Ссылки позиции не соответствуют видимым объектам этой страницы.');
      if (!layers.has(match.layer)) layers.set(match.layer,new Set());
      layers.get(match.layer).add(match.object);
    }
    const selected = vgcore ? page.layers.filter(layer=>layer.visible && layer.printable) :
      page.layers.filter(layer=>layers.has(layer)).map(layer=>({
      ...layer, printable:true, shapes:layer.shapes.filter(object=>layers.get(layer).has(object)),
    }));
    const scene = { ...document, master:[], master_guides:[], pages:[{...page,layers:selected}] };
    const wholePage = row.layout?.preparedPage === true || row.method === 'page';
    const pageBounds = {x0:0,y0:0,x1:page.size.width,y1:page.size.height};
    if (vgcore && !row.bounds_mm)
      throw Error('Для PNG по снимку VGCore пересчитайте сохранённый заказ, чтобы получить координаты позиции.');
    const bounds = wholePage ? pageBounds : vgcore ? row.bounds_mm : measuredBounds(scene,row.refs.length);
    const {x0,y0,x1,y1} = bounds;
    const width=x1-x0, height=y1-y0;
    if (![x0,y0,width,height,row.width,row.height].every(Number.isFinite) || width<=0 || height<=0 ||
        Math.abs(width-row.width) > 0.1 || Math.abs(height-row.height) > 0.1)
      throw Error('Габариты превью расходятся с расчётом. Повторите анализ позиции.');
    // Use a small border around a crop to preserve antialiasing and edge strokes.
    // A prepared sheet uses its actual page frame, including the layout fields.
    const margin = wholePage || vgcore ? 0 : Math.max(0.1,Math.max(width,height)*0.02);
    const scale = 132 / (Math.max(width,height)+2*margin);
    scene.pages[0] = { ...scene.pages[0],
      size:{width:(width+2*margin)*scale,height:(height+2*margin)*scale},
      layers:selected.map(layer=>({...layer, shapes:layer.shapes.map(object=>{
        const [a,b,c,d,x,y] = object.transform;
        return {...object, transform:[a*scale,b*scale,c*scale,d*scale,(x-x0+margin)*scale,(y-y0+margin)*scale]};
      })})),
    };
    return scene;
  };
}

export function cropPosition(document,row) { return createPositionCropper(document)(row); }

async function convert(cli, directory, source, output) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(SystemRoot|WINDIR|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE|SystemDrive)$/i.test(name)));
  try {
    await run(cli,['convert',source,output],{
      cwd:directory,env,windowsHide:true,shell:false,timeout:120000,maxBuffer:256*1024,
    });
  } catch {
    throw Error('TraceDraw не смог построить сцену или PNG.');
  }
}

export async function renderFilePreviews(file) {
  const cli = await verifiedTraceDrawCli();
  const directory = await mkdtemp(join(tmpdir(),'print-hub-preview-'));
  const input = join(directory,'input.cdr');
  const model = join(directory,'model.tdraw');
  const scene = join(directory,'position.tdraw');
  const image = join(directory,'position.png');
  try {
    if ((await stat(file.source.path)).size > modelLimit) throw Error('CDR превышает лимит TraceDraw.');
    await copyFile(file.source.path,input,constants.COPYFILE_EXCL);
    if (await digest(input) !== file.source.sha256)
      throw Error('Исходник изменился после анализа. Превью не построено.');
    await convert(cli,directory,'input.cdr','model.tdraw');
    if ((await stat(model)).size > modelLimit) throw Error('Модель TraceDraw превышает 256 МиБ.');
    const packed = await readFile(model);
    const json = packed[0]===31 && packed[1]===139 ? await unzip(packed,{maxOutputLength:modelLimit}) : packed;
    const crop = createPositionCropper(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(json)));
    const captions = [];
    for (const [i,row] of file.items.entries()) {
      try {
        await writeFile(scene,JSON.stringify(crop(row)));
        await rm(image,{force:true});
        await convert(cli,directory,'position.tdraw','position.png');
        if ((await stat(image)).size > pngLimit) throw Error('PNG превышает допустимый размер.');
        const bytes = await readFile(image);
        if (bytes.length < 33 || bytes.subarray(0,8).toString('hex')!==pngSignature || bytes.toString('ascii',12,16)!=='IHDR')
          throw Error('TraceDraw не создал корректный PNG.');
        const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
        if (!width || !height || width>1024 || height>1024) throw Error('Размер PNG вне ожидаемого диапазона.');
        const source = `preview-${i}.png`, output = `report-${i}.png`;
        await copyFile(image,join(directory,source),constants.COPYFILE_EXCL);
        const amount = row.price == null ? 'не определена' :
          row.price.toLocaleString('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2}) +
            ' ' + currencySymbol(file.units.currency);
        captions.push({source,output,lines:[
          'Размеры · '+measurement(row.width)+' × '+measurement(row.height)+' мм',
          'Площадь · '+measurement(row.area)+' м²', 'Стоимость · '+amount,
        ]});
      } catch (error) {
        throw Error(file.source.original_name + ', страница ' + row.page + ', позиция ' + row.id + ' — ' + error.message);
      }
    }
    const manifest = join(directory,'captions.json');
    await writeFile(manifest,JSON.stringify({rows:captions}),{flag:'wx'});
    try {
      await run('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',captionScript,manifest],
        {cwd:directory,windowsHide:true,shell:false,timeout:120000,maxBuffer:256*1024});
    } catch {
      throw Error('Не удалось добавить размеры, площадь и стоимость на PNG.');
    }
    return await Promise.all(captions.map(async ({output}) => {
      const path = join(directory,output);
      if ((await stat(path)).size > pngLimit) throw Error('PNG с параметрами превышает допустимый размер.');
      const bytes = await readFile(path);
      return {bytes,width:bytes.readUInt32BE(16),height:bytes.readUInt32BE(20)};
    }));
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
}
