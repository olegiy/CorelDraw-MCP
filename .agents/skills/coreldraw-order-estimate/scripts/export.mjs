import { constants, createReadStream, existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir, homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, parse, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { manifest, calculateFile, keyFor, fileReport, summarize, schema } from './report-model.mjs';
import { orderHtml, indexHtml } from './report-html.mjs';
import { measurement } from './measurement-format.mjs';
import { materialKey } from './estimate.mjs';
import { currencySymbol, defaultCurrency } from './currency.mjs';

export const runtime = process.env.CODEX_SPREADSHEET_RUNTIME ||
  join(homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node');
const node = join(runtime, 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
export const hasRuntime = existsSync(node) && existsSync(join(runtime, 'node_modules', '@oai', 'artifact-tool'));
const json = value => JSON.stringify(value, null, 2) + '\n';
const save = (path, data) => writeFile(path, data, { flag: 'wx' });
export async function digest(path) {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(path)) sha.update(chunk);
  return sha.digest('hex');
}

async function plainPath(path) {
  for (let p = path; p !== dirname(p); p = dirname(p))
    if ((await lstat(p)).isSymbolicLink()) throw Error('Ссылка в пути. Выберите обычный локальный каталог.');
}

function safe(name, length = 78) {
  // В локальной ссылке Excel символ # обозначает переход к закладке.
  const value = Array.from(name.replace(/[<>:"/\\|?*#\x00-\x1f]/g, '_').trim())
    .slice(0, length).join('').replace(/[ .]+$/g, '');
  return !value || /^(con|aux|nul|prn|com\d|lpt\d)(\.|$)/i.test(value) ? '_' + value : value;
}

function unique(name, seen) {
  let candidate = name;
  for (let i = 2; seen.has(candidate.toLowerCase()); i++) candidate = name + ' (' + i + ')';
  seen.add(candidate.toLowerCase());
  return candidate;
}

function label(report) {
  const { items, totals, status } = report;
  const row = items.length === 1 ? items[0] : null;
  let area = measurement(totals.preliminary_area);
  if (row?.products_area && (row.quantity === row.placed || !row.quantity))
    area = measurement(row.products_area) + ' из ' + area;
  else if (row && row.quantity > row.placed)
    area = measurement(row.area / row.quantity) + ' × ' + row.quantity + ' = ' + area;
  const cut = items.every(r => r.cut === 'да') ? ' Р' : items.every(r => r.cut === 'нет') ? ' БР' : '';
  return `[${area} м²${cut}${status === 'Рассчитано' ? '' : ' ПРОВЕРИТЬ'}]`;
}

function buildOrder({ name, customer, files }, rates, now, folders, currency) {
  const reports = files.map(f => calculateFile(f, { name, customer }, rates, now, currency));
  const materials = new Map();
  for (const f of reports) {
    const keys = new Set(f.items.map(r => materialKey(r.material)));
    const material = keys.size === 1 ? f.items[0].material ?? 'Материал не уточнён' : 'Несколько материалов';
    const key = materialKey(material);
    const group = materials.get(key) ?? { material, files: [], area: 0 };
    group.area += f.totals.preliminary_area;
    group.files.push(f);
    materials.set(key, group);
  }
  const seen = new Set(), subdirs = new Set();
  for (const group of materials.values()) {
    const subdir = materials.size > 1 ? unique(safe(group.material, 36) + ' — ' + measurement(group.area) + ' м²', subdirs) + '/' : '';
    for (const f of group.files) {
      const original = parse(f.source.original_name).name.replace(/\s*\[[^\]]*м²[^\]]*\]$/iu, '');
      const stem = unique(subdir + safe(original, 52) + ' ' + label(f), seen);
      f.copy = { cdr: stem + '.cdr', json: stem + '.json' };
    }
  }
  const checked = reports.map(f => fileReport.parse(f));
  const report = summarize(checked);
  const dir = unique(`${safe(name, 55)} — ${measurement(report.totals.preliminary_area)} м² — ${report.status}`, folders);
  return { dir, report, files: checked };
}

async function workbook(orders, prices, previews, currency) {
  if (!hasRuntime) throw Error('Для Excel требуется среда Codex с пакетом @oai/artifact-tool.');
  const work = await mkdtemp(join(tmpdir(), 'corelmcp-xlsx-'));
  const modules = join(work, 'node_modules');
  const builder = join(work, 'workbook.mjs');
  const output = join(work, 'report.xlsx');
  try {
    await symlink(join(runtime, 'node_modules'), modules, process.platform === 'win32' ? 'junction' : 'dir');
    await copyFile(new URL('./workbook.mjs', import.meta.url), builder, constants.COPYFILE_EXCL);
    await save(join(work, 'input.json'), json({ orders, prices, previews, symbol:currencySymbol(currency) }));
    await promisify(execFile)(node, [builder], { cwd: work, windowsHide: true, shell: false, timeout: 180000 });
    return await readFile(output);
  } finally {
    if (existsSync(modules)) await unlink(modules);
    for (const path of [builder, output, output + '.inspect.ndjson', join(work, 'input.json')])
      await rm(path, { force: true });
    await rmdir(work);
  }
}

export async function exportOrders(input, destination, {renderPreviews} = {}) {
  const { orders, prices, currency = defaultCurrency } = manifest.parse(input);
  const root = resolve(destination);
  if (existsSync(root)) throw Error('Для выгрузки укажите новую папку. Замена файлов запрещена.');
  await plainPath(dirname(root));
  const sources = new Set();
  for (const { files } of orders) for (const f of files) {
    if (!isAbsolute(f.path) || extname(f.path).toLowerCase() !== '.cdr' || /^[/\\]{2}/.test(f.path))
      throw Error('Требуется абсолютный путь к локальному CDR.');
    const path = resolve(f.path);
    await plainPath(path);
    const key = process.platform === 'win32' ? path.toLowerCase() : path;
    if (sources.has(key)) throw Error('Один исходник указан дважды.');
    sources.add(key);
    if (!(await lstat(path)).isFile() || await digest(path) !== f.sha256)
      throw Error('Исходник изменился. Повторите анализ CDR.');
  }
  const rates = new Map(prices.map(p => [keyFor(p), p.rate]));
  if (rates.size !== prices.length) throw Error('Повтор тарифа для материала и резки.');
  const now = new Date().toISOString(), folders = new Set();
  const batch = orders.map(o => buildOrder(o, rates, now, folders, currency));
  const png = new Map();
  const embedded = {};
  if (renderPreviews) {
    let bytes = 0;
    for (const {dir,files} of batch) for (const f of files) {
      const previews = await renderPreviews(f);
      if (previews.length !== f.items.length) throw Error('Число PNG не совпадает с позициями файла.');
      for (const [i,preview] of previews.entries()) {
        const path = f.copy.cdr.slice(0,-4) + ' — превью ' + (i+1) + '.png';
        const key = dir + '/' + path;
        bytes += preview.bytes.length;
        if (bytes > 128*1024*1024) throw Error('PNG превышают суммарный предел Excel. Выгрузите заказы отдельными комплектами.');
        png.set(key,preview.bytes);
        embedded[key] = {width:preview.width,height:preview.height,base64:preview.bytes.toString('base64')};
        f.items[i].preview_png = path;
      }
      fileReport.parse(f);
    }
  }
  const book = await workbook(batch, prices, embedded, currency);
  await mkdir(root);
  for (const { dir, report, files } of batch) {
    const folder = join(root, dir);
    await mkdir(folder);
    const created = new Set([folder]);
    for (const f of files) {
      const cdr = join(folder, f.copy.cdr);
      const parent = dirname(cdr);
      if (!created.has(parent)) {
        await mkdir(parent);
        created.add(parent);
      }
      await copyFile(f.source.path, cdr, constants.COPYFILE_EXCL);
      if (await digest(cdr) !== f.source.sha256 || await digest(f.source.path) !== f.source.sha256)
        throw Error('Контрольная сумма изменилась во время копирования. Выгрузка неполная.');
      for (const row of f.items)
        if (row.preview_png) await save(join(folder,row.preview_png),png.get(dir+'/'+row.preview_png));
      await save(join(folder, f.copy.json), json(f));
    }
    await save(join(folder, 'Расчёт.json'), json(report));
    await save(join(folder, 'Расчёт.html'), orderHtml(report, files));
  }
  await save(join(root, 'Схема.json'), json(schema()));
  await save(join(root, 'Сводный расчёт.xlsx'), book);
  await save(join(root, 'index.html'), indexHtml(batch));
  return root;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4) throw Error('Укажите входной JSON и новую папку выгрузки.');
    const input = JSON.parse((await readFile(process.argv[2], 'utf8')).replace(/^\uFEFF/, ''));
    console.log('Расчёт сохранён в ' + await exportOrders(input, process.argv[3]));
  } catch (error) {
    console.error(error.issues ? 'Проверьте поля входного JSON — ' + error.issues.map(i => i.path.join('.')).join(', ') :
      error.stderr?.slice(-1200) || error.message);
    process.exitCode = 1;
  }
}
