import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, operation, call, data } from './helpers.mjs';

async function fixture(t) {
  const runs = await mkdtemp(join(tmpdir(), 'corelmcp-protocol-'));
  const session = await connect({ fixture: true, runs });
  t.after(() => session.close());
  return { ...session, runs };
}
test('stdio negotiation publishes all tools and strict schemas', async t => {
  const session = await fixture(t);
  const list = await session.client.listTools();
  for (const name of ['corel_measure_shapes','corel_describe_api','corel_add_note','corel_export_diagnostics','corel_prune_artifacts','corel_list_artifacts','corel_guide']) assert(list.tools.some(tool => tool.name === name));
  assert(list.tools.every(tool => tool.inputSchema.type === 'object'));
  const execution = list.tools.find(tool => tool.name === 'corel_create_text');
  assert.equal(execution.annotations.destructiveHint, true);
  assert(list.tools.every(tool => !['corel_execute_vba', 'corel_build_vba'].includes(tool.name)));
  assert(execution.inputSchema.oneOf || execution.inputSchema.anyOf);
  assert.match(execution.description, /Текст|текст/);
});
test('invalid inputs fail before any job is created', async t => {
  const session = await fixture(t);
  for (const args of [{ request_id: 'bad', width_mm: -1 }, { width_mm: 1 }, { request_id: 'bad', surprise: true }]) {
    const result = await session.client.callTool({ name: 'corel_create_document', arguments: args });
    assert.equal(result.isError, true);
  }
  const traversal = await call(session, 'corel_get_job', { job_id: '..\\request.json' });
  assert.equal(traversal.error.code, 'INVALID_JOB_ID');
});
test('identical requests reuse persisted jobs; changed arguments conflict', async t => {
  const session = await fixture(t);
  const args = { request_id: 'one request', width_mm: 123 };
  const first = await operation(session, 'corel_create_document', args);
  const repeated = await call(session, 'corel_create_document', args);
  assert.equal(repeated.job_id, first.job_id);
  assert.equal(repeated.status, 'succeeded');
  const changed = await call(session, 'corel_create_document', { ...args, width_mm: 124 });
  assert.equal(changed.error.code, 'REQUEST_ID_CONFLICT');
  const saved = JSON.parse(await readFile(first.report_path, 'utf8'));
  assert.equal(saved.result.received.width_mm, 123);
  assert(first.log_tail.some(line => line.includes('Отправлено:')));
  assert(first.log_tail.some(line => line.includes('Завершено: succeeded')));
  const lastLine = await call(session, 'corel_get_job', { job_id: first.job_id, log_lines: 1 });
  assert.equal(lastLine.log_tail.length, 1); assert.equal(lastLine.log_truncated, true);
  const other = await connect({ fixture: true, runs: session.runs });
  try { assert.equal((await call(other, 'corel_create_document', args)).job_id, first.job_id); } finally { await other.close(); }
});
test('Unicode, Windows paths and literal shell metacharacters round trip', async t => {
  const session = await fixture(t);
  const text = 'Привет "$()" `backticks` C:\\Макеты с пробелами\\тест.cdr';
  const job = await operation(session, 'corel_edit_text', { request_id: 'юникод', document_id: 'synthetic', page_index: 1, static_ids: [1001], action: 'set_text', text });
  assert.equal(job.result.received.text, text);
});
test('deadline preserves busy state and late completion reconciles the result', async t => {
  const session = await fixture(t);
  const args = { request_id: 'slow', document_id: 'synthetic', page_index: 1, static_ids: [1001], action: 'set_text', text: 'delay', deadline_seconds: 1 };
  const first = await call(session, 'corel_edit_text', args);
  const timed = await call(session, 'corel_get_job', { job_id: first.job_id, wait_seconds: 2 });
  assert.equal(timed.status, 'timed_out');
  assert.equal(timed.deadline_exceeded, true);
  const busy = await call(session, 'corel_status');
  assert.equal(busy.error.code, 'BUSY');
  assert.equal((await call(session, 'corel_edit_text', args)).job_id, first.job_id);
  await new Promise(resolve => setTimeout(resolve, 600));
  const complete = await call(session, 'corel_get_job', { job_id: first.job_id });
  assert.equal(complete.status, 'succeeded');
  assert.equal(complete.deadline_exceeded, true);
  assert(complete.finished_at);
});
test('worker errors use MCP isError and retain structured diagnostics', async t => {
  const session = await fixture(t);
  const report = await operation(session, 'corel_edit_text', { request_id: 'failure', document_id: 'synthetic', page_index: 1, static_ids: [1001], action: 'set_text', text: 'fail' });
  const result = await session.client.callTool({ name: 'corel_get_job', arguments: { job_id: report.job_id } });
  assert.equal(result.isError, true);
  assert.equal(data(result).error.number, 123);
  const unknown = await operation(session, 'corel_edit_text', { request_id: 'unknown', document_id: 'synthetic', page_index: 1, static_ids: [1001], action: 'set_text', text: 'lose executor' });
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.error.code, 'EXECUTOR_LOST');
});
test('a fresh chat with neither job_id nor the original message is blocked and can recover the uncertain outcome for explicit review', async t => {
  const runs = await mkdtemp(join(tmpdir(), 'corelmcp-new-chat-'));
  const first = await connect({ runs, fixture: true });
  t.after(() => first.close());
  const original = await operation(first, 'corel_edit_text', {
    request_id: 'lost-original-message', document_id: 'synthetic', page_index: 1, static_ids: [1001], action: 'set_text', text: 'lose executor',
  });
  assert.equal(original.status, 'unknown');
  assert.equal(original.error.code, 'EXECUTOR_LOST');
  // The caller of this new chat only knows the runs directory; it has no job number or old arguments.
  const fresh = await connect({ runs, fixture: true });
  t.after(() => fresh.close());
  const edit = { document_id: 'synthetic', page_index: 1, static_ids: [1001], action: 'set_text', text: 'new edit' };
  const blocked = await call(fresh, 'corel_edit_text', { request_id: 'brand-new-id', ...edit });
  assert.equal(blocked.error.code, 'SAFETY_BARRIER');
  const recoveredId = blocked.error.message.match(/req-[a-f0-9]{64}/)?.[0];
  assert.equal(recoveredId, original.job_id);
  const readOnly = await operation(fresh, 'corel_status', {});
  assert.equal(readOnly.status, 'succeeded');
  const recovered = await call(fresh, 'corel_get_job', { job_id: recoveredId });
  assert.equal(recovered.status, 'unknown');
  assert.equal(recovered.error.code, 'EXECUTOR_LOST');
  assert.equal(recovered.document_id, 'synthetic');
  assert.equal(recovered.page_index, 1);
  const review = await operation(fresh, 'corel_acknowledge_outcome', {
    request_id: 'explicit-review', job_id: recoveredId, note: 'Оператор проверил документ после потери исполнителя; состояние принято без повтора.',
  });
  assert.equal(review.status, 'succeeded');
  assert.equal(review.result.original_outcome_preserved, true);
  assert.equal(review.result.automatic_replay_allowed, false);
  const preserved = await call(fresh, 'corel_get_job', { job_id: recoveredId });
  assert.equal(preserved.status, 'unknown');
  assert.equal(preserved.error.code, 'EXECUTOR_LOST');
  assert.equal(preserved.resolution.kind, 'explicit_review');
  const admitted = await operation(fresh, 'corel_edit_text', { request_id: 'after-explicit-review', ...edit });
  assert.equal(admitted.status, 'succeeded');
});
test('completed preview includes an MCP PNG image only when requested', async t => {
  const session = await fixture(t);
  const report = await operation(session, 'corel_preview', { document_id: 'synthetic' });
  const image = await session.client.callTool({ name: 'corel_get_job', arguments: { job_id: report.job_id, include_preview: true } });
  assert.equal(image.content[1].type, 'image');
  assert.equal(image.content[1].mimeType, 'image/png');
  const plain = await session.client.callTool({ name: 'corel_get_job', arguments: { job_id: report.job_id } });
  assert.equal(plain.content.length, 1);
});
