import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const proposal = z.strictObject({
  positionId: z.string(),
  quantity: z.number().int().positive().max(999999999).optional(),
  material: z.string().trim().min(1).max(120).optional(),
  cut: z.enum(['yes', 'no']).optional(),
  geometryRef: z.string().regex(/^[1-9]\d{0,2}$/).optional(),
}).refine(value => value.quantity !== undefined || value.material !== undefined || value.cut !== undefined ||
  value.geometryRef !== undefined);

const objectKinds = new Set(['group','curve','path','rect','ellipse','polygon','clipframe','bitmap','text']);
const payloadLimit = 60 * 1024;
const objectLimit = 96;

export function geometryContext(objects, outerRef) {
  const visible = objects.filter(item => item.visible && item.printable);
  const shown = visible.slice(0,objectLimit);
  const ids = new Map(shown.map((item,index) => [item.ref,String(index+1)]));
  const firstBounds = shown.find(item => item.bounds_mm)?.bounds_mm;
  const rounded = value => Math.round(value * 10) / 10;
  const packed = shown.map(item => {
    const b = item.bounds_mm;
    return {
      id:ids.get(item.ref), parent:ids.get(item.parent) ?? null,
      type:objectKinds.has(item.type) ? item.type : 'other',
      boundsMm:b ? [b.x0-firstBounds.x0,b.y0-firstBounds.y0,b.x1-b.x0,b.y1-b.y0].map(rounded) : null,
      filled:!!item.fill?.fill && item.fill.fill !== 'none', closed:item.closed === true,
      outline:!!item.stroke, spotOutline:item.stroke?.color?.model === 'spot',
    };
  });
  return {objects:packed, omittedObjects:visible.length-shown.length,
    outerId:ids.get(outerRef), outerRef:ids.has(outerRef) ? outerRef : undefined};
}

export function requestSuggestions(positions) {
  const cwd = fileURLToPath(new URL('../../../webhost/', import.meta.url));
  const python = join(cwd, '.venv', 'Scripts', 'python.exe');
  return new Promise((resolve, reject) => {
    const process = execFile(python, ['-I', '-X', 'utf8', '-c',
      'import runpy, sys; sys.path.insert(0, "."); runpy.run_module("corel_agent.print_hub_model", run_name="__main__")'],
    { cwd, windowsHide: true, timeout: 60000, maxBuffer: 256 * 1024 }, (error, stdout) => {
      if (error) return reject(Error('Модель недоступна.'));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(Error('Модель вернула неполный ответ.')); }
    });
    process.stdin.on('error', () => {});
    process.stdin.end(JSON.stringify(positions));
  });
}

export async function confirmedAnswers(positions, evidence, provider) {
  const candidates = [], inputs = [];
  for (const position of positions) {
    const {binding,method,widthMm,heightMm,quantityUnit,issues} = position;
    const e = evidence.get(binding.positionId);
    if (!e) continue;
    const context = e.context;
    const input = {
      positionId:String(inputs.length+1), method, widthMm, heightMm, quantityUnit,
      questions:issues.map(({kind}) => kind), hints:e.hints,
      ...(context?.objects.length && {objects:context.objects,omittedObjects:context.omittedObjects}),
    };
    if (Buffer.byteLength(JSON.stringify([...inputs,input])) > payloadLimit) break;
    inputs.push(input);
    candidates.push(position);
    if (inputs.length === 64) break;
  }
  if (!inputs.length) return [];
  const rows = z.array(proposal).max(candidates.length).parse(await provider(inputs));
  const seen = new Set();
  return rows.flatMap(({positionId,geometryRef,...fields}) => {
    const index = inputs.findIndex(input => input.positionId === positionId);
    if (index < 0 || seen.has(positionId)) throw Error('Неверная привязка подсказки.');
    seen.add(positionId);
    const hints = inputs[index].hints;
    const verified = Object.fromEntries(Object.entries(fields)
      .filter(([name,value]) => hints[name]?.length === 1 && hints[name][0] === value));
    const context = evidence.get(candidates[index].binding.positionId).context;
    if (geometryRef && context?.omittedObjects === 0 && context.outerId === geometryRef && context.outerRef)
      verified.geometryRef = context.outerRef;
    if (!Object.keys(verified).length) return [];
    return [{binding:candidates[index].binding,...verified,origin:'model',
      note:verified.geometryRef ? 'Внешняя граница предложена моделью и сверена с габаритами всех печатных элементов.' :
        'Модель сверила значение с однозначной техпометкой в снимке.'}];
  });
}

export async function collectSuggestions(positions, provider) {
  // The desktop flow runs in manual mode. Tests or a later explicitly configured
  // provider receive only measurements and question types.
  if (!provider) return;
  const parsed = z.array(proposal).safeParse(await provider(positions.map(({binding,method,widthMm,heightMm,issues}) =>
    ({ positionId:binding.positionId,method,widthMm,heightMm,questions:issues.map(issue => issue.kind) }))));
  if (!parsed.success) throw Error('Некорректный формат предложений разбора.');
  const byId = new Map(positions.map(position => [position.binding.positionId,position]));
  for (const suggestion of parsed.data) {
    const position = byId.get(suggestion.positionId);
    if (!position || position.suggestion) throw Error('Предложение не привязано к уникальной позиции снимка.');
    position.suggestion = suggestion;
  }
}
