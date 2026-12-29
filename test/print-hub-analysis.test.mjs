import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeSource } from '../tools/print-hub/bridge/analysis.mjs';

const path = 'C:\\Заказы\\Лист.cdr';
const hash = 'a'.repeat(64);
const pages = [1, 2].map(page_index => ({ page_index, width_mm: 100, height_mm: 200, layers: 2 }));
const items = [
  { ref: 'td:1', parent: null, page_index: null, type: 'text', layer: 'Мастер', visible: true, printable: false },
  { ref: 'td:2', parent: null, page_index: 1, type: 'group', layer: 'Объекты', visible: true, printable: true,
    bounds_mm: { left: -10, bottom: 1, right: 12, top: 20 } },
  { ref: 'td:3', parent: 'td:2', page_index: 1, type: 'rect', layer: 'Объекты', visible: false, printable: true,
    bounds_mm: { left: -10, bottom: 1, right: 12, top: 20 } },
];
function fixture({ mode, statuses = [], reports = [] } = {}) {
  const calls = [];
  let request;
  let id = 0;
  return { calls, async call(name, args) {
    calls.push({ name, args });
    if (name === 'corel_analyze_cdr') {
      request = args;
      return { job_id: 'job-' + ++id };
    }
    assert.equal(name, 'corel_get_job');
    assert.equal(args.job_id, 'job-' + id);
    const status = statuses.shift() ?? 'succeeded';
    if (status === 'running' || status === 'timed_out') return { job_id: args.job_id, status };
    const cleanup = { completed: mode !== 'cleanup' };
    const data = {
      source_sha256: mode === 'hash' && request.detail === 'objects' ? 'b'.repeat(64) : hash,
      source_bytes: 83, total_pages: 2,
      pages_truncated: !request.page_index, pages: request.page_index === 2 ? [pages[1]] : [pages[0]],
      version_candidates: [{ source_page: 1, print_page: 2 }],
      visited: 3, matched: 3, items: [], next_offset: null,
    };
    if (request.detail === 'objects') {
      data.items = request.offset === 0 ? items.slice(0, 2) : items.slice(2);
      data.next_offset = request.offset === 0 && mode !== 'gap' ? 2 : null;
      if (mode === 'orphan' && request.offset === 2) data.items = [{ ...items[2], parent: 'td:999' }];
      if (mode === 'text' && request.offset === 0)
        data.items[1] = { ...items[1], type: 'text', bounds_mm: undefined };
    }
    return { job_id: args.job_id, status, tool: 'corel_analyze_cdr', cleanup,
      warnings: ['Предупреждение TraceDraw.'], partial: mode === 'partial', result: data, ...reports.shift() };
  } };
}

test('полная сводка, недостающая страница, скрытые и мастер-объекты, версии и предупреждения', async () => {
  const client = fixture();
  const snapshots = [];
  const result = await analyzeSource(path, client, event => snapshots.push(event));
  assert.deepEqual(result.pages, pages);
  assert.deepEqual(result.items, items);
  assert.equal(result.source_sha256, hash);
  assert.equal(result.version_candidates[0].print_page, 2);
  assert.deepEqual(result.warnings, ['Предупреждение TraceDraw.']);
  assert.equal(snapshots.filter(event => event.phase === 'accepted').length, 4);
  const reads = client.calls.filter(c => c.name === 'corel_analyze_cdr').map(c => c.args);
  assert.deepEqual(reads[0], { path, detail: 'summary' });
  assert(reads.slice(1).every(args => args.source_sha256 === hash));
  assert(reads.filter(args => args.detail === 'objects').every(args => args.include_hidden === true));
});

for (const [mode, code] of [['gap', 'INCOMPLETE_REPORT'], ['hash', 'CDR_CHANGED'],
  ['partial', 'OUTCOME_UNCERTAIN'], ['cleanup', 'OUTCOME_UNCERTAIN'], ['orphan', 'INCOMPLETE_REPORT']]) {
  test('прервать анализ при ' + mode, async () => {
    await assert.rejects(() => analyzeSource(path, fixture({ mode })), { code });
  });
}

test('после timed_out опрашивается тот же job_id', async () => {
  const client = fixture({ statuses: ['running', 'timed_out', 'succeeded'] });
  const result = await analyzeSource(path, client);
  assert.equal(result.items.length, 3);
  assert.deepEqual(client.calls.slice(1, 4).map(x => x.args.job_id), ['job-1', 'job-1', 'job-1']);
});

test('после unknown или потери ответа команда не отправляется повторно', async () => {
  const client = fixture({ statuses: ['unknown'] });
  await assert.rejects(() => analyzeSource(path, client), { code: 'OUTCOME_UNCERTAIN', jobId: 'job-1' });
  assert.equal(client.calls.filter(c => c.name === 'corel_analyze_cdr').length, 1);
  let calls = 0;
  await assert.rejects(() => analyzeSource(path, { call() { calls++; throw Error('Связь потеряна'); } }),
    { code: 'OUTCOME_UNCERTAIN' });
  assert.equal(calls, 1);
});

test('объект без надёжных габаритов сохраняется для уточнения', async () => {
  const result = await analyzeSource(path, fixture({ mode: 'text' }));
  assert.deepEqual(result.review_items, [{ ref: 'td:2', page_index: 1, reason: 'Габариты не подтверждены.' }]);
  assert.equal(result.items.length, 3);
  assert.match(result.warnings[1], /габариты/);
});
