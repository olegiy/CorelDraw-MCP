import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const proposal = z.strictObject({
  positionId: z.string(),
  quantity: z.number().int().positive().max(999999999).optional(),
  material: z.string().trim().min(1).max(120).optional(),
  cut: z.enum(['yes', 'no']).optional(),
}).refine(value => value.quantity !== undefined || value.material !== undefined || value.cut !== undefined);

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
  const candidates = positions.filter(position => evidence.has(position.binding.positionId)).slice(0,64);
  if (!candidates.length) return [];
  const inputs = candidates.map(({binding, method, widthMm, heightMm, quantityUnit, issues}, index) => ({
    positionId:String(index + 1), method, widthMm, heightMm, quantityUnit,
    questions:issues.map(({kind}) => kind), hints:evidence.get(binding.positionId),
  }));
  const rows = z.array(proposal).max(candidates.length).parse(await provider(inputs));
  const seen = new Set();
  return rows.flatMap(({positionId,...fields}) => {
    const index = inputs.findIndex(input => input.positionId === positionId);
    if (index < 0 || seen.has(positionId)) throw Error('Неверная привязка подсказки.');
    seen.add(positionId);
    const hints = inputs[index].hints;
    const verified = Object.fromEntries(Object.entries(fields)
      .filter(([name,value]) => hints[name]?.length === 1 && hints[name][0] === value));
    if (!Object.keys(verified).length) return [];
    return [{binding:candidates[index].binding,...verified,origin:'model',
      note:'Модель сверила значение с однозначной техпометкой в снимке.'}];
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
