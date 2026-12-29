import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifiedTraceDrawCli } from '../dist/cdr-analysis.js';
import { connect, operation } from './helpers.mjs';

const directory = fileURLToPath(new URL('../artifacts/tracedraw/' + randomUUID() + '/', import.meta.url));
const live = process.argv[2] === '--live';
if (live && process.env.CORELDRAW_WORKER_LIVE !== '1')
  throw new Error('Для проверки в CorelDRAW задайте CORELDRAW_WORKER_LIVE=1.');
const manual = !live && process.argv[2];
if (live && process.argv.length > 3) throw new Error('Живая проверка работает только с собственным примером.');
const source = manual || join(directory, 'Пример с пробелами.cdr');
const destination = join(directory, 'Копия.cdr');
mkdirSync(directory, { recursive: true });

async function example() {
  const title = {
    id: 3, name: null, transform: [1, 0, 0, 1, 0, 0], visible: true, locked: false, opacity: 1,
    fill: { fill: 'solid', model: 'rgb', r: 0, g: 0, b: 0 }, stroke: null, shadow: null,
    kind: {
      type: 'text', origin: { x: 8, y: 17 }, frame: null, align: 'left',
      spans: [
        { text: 'Кофе ', font_family: 'Arial', size_pt: 12, bold: true, italic: false,
          fill: { fill: 'solid', model: 'rgb', r: 0.6, g: 0.2, b: 0.1 } },
        { text: '200 г', font_family: 'Arial', size_pt: 12, bold: false, italic: false },
      ],
    },
  };
  const layer = { id: 2, name: 'Печать', visible: true, printable: true, locked: false, shapes: [title] };
  const page = { id: 1, name: 'Пример', size: { width: 90, height: 30.6 }, layers: [layer] };
  const model = join(directory, 'sample.tdraw');
  writeFileSync(model, JSON.stringify({ title: 'Проверка', pages: [page], ids: { next: 4 } }), { flag: 'wx' });
  execFileSync(await verifiedTraceDrawCli(), ['convert', model, source], {
    cwd: directory, windowsHide: true, shell: false, timeout: 60000,
    env: { ...process.env, TRACEDRAW_CDR_VERSION: '27' },
  });
}

if (!manual) await example();
const session = await connect({ runs: join(directory, 'runs') });
const owned = new Set();
let safeToClose = true;
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
async function ok(tool, args) {
  safeToClose = false;
  const job = await operation(session, tool, args, 130000);
  safeToClose = job.cleanup?.completed === true && (job.status === 'succeeded'
    || (job.status === 'failed' && job.error?.applied === false));
  if (!safeToClose) console.error('Нужно проверить задание перед следующей правкой — ' + job.job_id);
  assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
  assert.equal(job.cleanup?.completed, true);
  if (job.warnings.length) console.warn(job.warnings.join('\n'));
  return job.result;
}

async function close(id) {
  assert(owned.has(id));
  owned.delete(id);
  await ok('corel_close_document', { request_id: randomUUID(), document_id: id, discard_changes: true });
}

async function openCopy(args) {
  const doc = await ok('corel_open_document', { request_id: randomUUID(), ...args });
  assert.equal(doc.path, destination);
  owned.add(doc.document_id);
  return doc.document_id;
}

async function inspect(document_id, target) {
  const result = await ok('corel_inspect_document', { document_id, page_index: 1, include_text: true });
  const found = result.shapes.filter(shape => shape.text === target);
  assert.equal(found.length, 1);
  return found[0].static_id;
}

async function checkNative(hash) {
  const copy = { path: source, copy_to: destination, source_sha256: hash };
  const stale = await operation(session, 'corel_open_document', {
    request_id: randomUUID(), ...copy, source_sha256: '0'.repeat(64),
  });
  assert.equal(stale.error?.code, 'CDR_CHANGED');
  assert.equal(stale.error.applied, false);
  assert(!existsSync(destination));
  const document_id = await openCopy(copy);
  assert.equal(digest(destination), hash);
  const target = await inspect(document_id, 'Кофе 200 г');
  await ok('corel_edit_text', { request_id: randomUUID(), document_id, page_index: 1,
    static_ids: [target], action: 'replace_literal', old: '200 г', new: '500 г', case_sensitive: true });
  await inspect(document_id, 'Кофе 500 г');
  await ok('corel_save_document', { request_id: randomUUID(), document_id });
  await close(document_id);
  const reopened = await openCopy({ path: destination });
  await inspect(reopened, 'Кофе 500 г');
  await close(reopened);
  const edited = await ok('corel_analyze_cdr', { path: destination, detail: 'spans', query: '500 г' });
  assert.equal(edited.matched, 1);
  assert.equal(edited.items[0].spans[0].bold, true);
  assert.equal(digest(source), hash);
  console.log('Копия открыта, текст изменён через CorelDRAW и проверен после сохранения. Исходный CDR совпадает побайтно.');
}

try {
  const result = await ok('corel_analyze_cdr', { path: source, detail: 'spans',
    ...(manual ? (process.argv[3] ? { query: process.argv[3] } : {}) : { query: 'кофе 200' }) });
  if (manual) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    assert.equal(result.source_sha256, digest(source));
    assert.equal(result.matched, 1);
    assert.deepEqual(result.items[0].spans.map(run => run.text), ['Кофе ', '200 г']);
    assert.equal(result.items[0].spans[0].bold, true);
    assert.equal(result.items[0].spans[0].fill.model, 'rgb');
    assert.equal(result.items[0].spans[1].bold, false);
    assert(result.selection_bytes < result.model_bytes);
    console.log('Проверено чтение CDR 27, поиск по двум фрагментам и сохранение оформления в JSON.');
    if (live) await checkNative(result.source_sha256);
  }
} finally {
  try {
    if (safeToClose) for (const id of owned) await close(id);
  } finally {
    await session.close();
    console.log('Отчёты проверки — ' + directory);
  }
}
