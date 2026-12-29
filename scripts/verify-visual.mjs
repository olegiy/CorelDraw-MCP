import { randomUUID, createHash } from 'node:crypto';
import { createReadStream, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { connect, operation } from '../test/helpers.mjs';
import { assertNoLinks } from '../dist/artifacts.js';
import { analyzeCdrSchema } from '../dist/tools.js';

const [source, page, frame, secondFrame, candidate] = process.argv.slice(2);
if (process.env.CORELDRAW_WORKER_LIVE !== '1') throw Error('Используйте npm.cmd run verify:visual');
const directory = resolve('artifacts/visual', randomUUID());
mkdirSync(directory, { recursive: true });
console.log('Папка проверки — ' + directory);
async function digest(path) {
  analyzeCdrSchema.parse({ path });
  assertNoLinks(path);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
const original = await digest(source);
const other = candidate && await digest(candidate);
const session = await connect({ runs: join(directory, 'runs') });
const owned = new Set();
let safe = true;
async function run(name, args = {}) {
  safe = false;
  const job = await operation(session, 'corel_' + name, args, 130000);
  safe = job.cleanup?.completed === true && (job.status === 'succeeded' ||
    (job.status === 'failed' && job.error?.applied === false));
  if (!safe || job.status !== 'succeeded') throw Error(JSON.stringify([job.job_id, job.status, job.error]));
  return job;
}
async function open(path, copy_to, source_sha256) {
  const { result } = await run('open_document', { request_id: randomUUID(), path,
    ...(copy_to ? { copy_to, source_sha256 } : {}) });
  if (result.path !== (copy_to ?? path)) throw Error('Путь открытой копии не совпадает');
  owned.add(result.document_id);
  return result.document_id;
}
async function close(document_id) {
  if (!owned.delete(document_id)) throw Error('Неизвестный документ');
  await run('close_document', { request_id: randomUUID(), document_id });
}
async function render(document_id, id, compare_job_id) {
  const scope = { document_id, page_index: Number(page) };
  const filter = id ? { static_ids: [id] } : {};
  const { result } = await run('inspect_document', { ...scope, ...filter });
  const shape = id && result.shapes.find(s => s.static_id === id);
  if (id && !shape) throw Error('Нет рамки с указанным StaticID');
  const curve = shape?.type === 3 ? (await run('inspect_curve', { ...scope, static_id: id })).result : null;
  const job = await run('preview', { ...scope, target: 'page', max_size: 1800,
    ...(id ? { frame_static_id: id } : {}), ...(compare_job_id ? { compare_job_id } : {}) });
  return { job_id: job.job_id, ...job.result, subpaths: curve?.subpaths, appearance: shape?.appearance };
}
function report(a, b) {
  const image = file => '<img src="data:image/png;base64,' + readFileSync(file).toString('base64') + '">';
  const message = b.comparison === 'size_mismatch' ? 'Размеры различаются. Сравнение пикселей пропущено.'
    : b.uniform ? 'Однотонное изображение. Проверьте область вручную.'
    : b.comparison === 'identical' ? 'Пиксели совпадают.' :
      'Изменено ' + b.changed_pixels + ' из ' + b.total_pixels + ' пикселей (' + b.changed_percent.toFixed(3) + '%).';
  const size = r => [r.width_mm, r.height_mm].map(x => +x.toFixed(3)).join(' × ') + ' мм';
  const html = '<!doctype html><html lang="ru"><meta charset="utf-8"><title>Проверка CorelDRAW</title>' +
    '<style>body{max-width:980px;margin:32px auto;padding:0 20px;font:16px Segoe UI,sans-serif;color:#142d39;background:#eef3f6}img{width:100%;display:block}h2{font-size:17px;margin:24px 0 8px}</style>' +
    '<h1>Сравнение в CorelDRAW</h1><p>' + message + '</p><h2>Образец · ' + size(a) + '</h2>' + image(a.path) +
    '<h2>' + (candidate ? 'Второй макет' : 'После сохранения и повторного открытия') + ' · ' + size(b) + '</h2>' + image(b.path) +
    (b.difference_path ? '<h2>Различия</h2><p>Красным показано, где стало темнее, синим — светлее, фиолетовым — смена оттенка при равной яркости.</p>' + image(b.difference_path) : '') +
    '<p>Проверка видимого изображения не подтверждает имя плашечного цвета или настройки печати.</p></html>';
  writeFileSync(join(directory, 'comparison.html'), html);
  writeFileSync(join(directory, 'comparison.json'), JSON.stringify({ before: a, after: b }, null, 2));
  console.log(message);
}
try {
  await run('status');
  const copy = join(directory, 'sample.cdr');
  const first = await open(source, copy, original);
  const a = await render(first, Number(frame));
  if (!candidate) await run('save_document', { document_id: first, request_id: randomUUID() });
  await close(first);
  const second = candidate ? await open(candidate, join(directory, 'candidate.cdr'), other) : await open(copy);
  const b = await render(second, Number(candidate ? secondFrame : frame), a.job_id);
  await close(second);
  if (await digest(source) !== original || (candidate && await digest(candidate) !== other)) throw Error('Исходные файлы изменились');
  report(a, b);
  if (b.uniform || b.comparison === 'size_mismatch' || (!candidate && b.comparison !== 'identical')) process.exitCode = 1;
} finally {
  try { if (safe) for (const id of owned) await close(id); }
  finally { await session.close(); }
}
