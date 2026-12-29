import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobManager } from '../dist/jobs.js';

test('native indeterminate outcome remains unknown with diagnostics and is never replayed', async t => {
  let calls=0;
  const jobs=new JobManager(mkdtempSync(join(tmpdir(),'corelmcp-native-unknown-')),{
    run:async()=>{calls++;return {ok:false,error:{code:'NATIVE_OUTCOME_UNKNOWN',stage:'native_applying',message:'Исход не подтверждён'},result:{partial:true,created_static_ids:[4]},cleanup:{completed:true}};},close(){}
  });
  t.after(()=>jobs.close());
  const first=jobs.submit('corel_create_batch',{request_id:'native-once'});
  await jobs.wait(first.job_id,1);
  const report=jobs.get(first.job_id);
  assert.equal(report.status,'unknown');assert.equal(report.error.code,'NATIVE_OUTCOME_UNKNOWN');
  assert.deepEqual(report.result.created_static_ids,[4]);
  assert.equal(jobs.submit('corel_create_batch',{request_id:'native-once'}).job_id,first.job_id);
  assert.equal(calls,1);
});

test('timeout preserves the slot and a late completion keeps the original request identity', async t => {
  let finish;
  const root = mkdtempSync(join(tmpdir(), 'corelmcp-late-job-'));
  let calls = 0;
  const executor = { run: () => { calls++; return calls === 1 ? new Promise(resolve => { finish = resolve; }) : Promise.resolve({ ok: true, cleanup: { completed: true } }); }, close() {} };
  const jobs = new JobManager(root, executor, 20);
  t.after(() => { finish?.({ ok: true }); jobs.close(); });
  const job = jobs.submit('synthetic', { request_id: 'once' });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(jobs.get(job.job_id).status, 'timed_out');
  assert.throws(() => jobs.submit('synthetic', {}), /занят/);
  finish({ ok: true, result: { observed: true } });
  await new Promise(resolve => setImmediate(resolve));
  await jobs.wait(job.job_id, 1);
  const completed = jobs.get(job.job_id);
  assert.equal(completed.status, 'succeeded'); assert.equal(completed.deadline_exceeded, true);
  assert.equal(jobs.submit('synthetic', { request_id: 'once' }).job_id, job.job_id);
  // Only after the late confirmed completion is visible may the next mutation be admitted.
  const next = jobs.submit('synthetic', { request_id: 'after-late-confirmation' });
  await jobs.wait(next.job_id, 1);
  assert.equal(jobs.get(next.job_id).status, 'succeeded');
  assert.equal(calls, 2);
});

test('transport close lets an in-flight mutation finish and writes its report', async () => {
  let finish;
  let closed = false;
  const executor = { run: () => new Promise(resolve => { finish = resolve; }), close: () => { closed = true; } };
  const jobs = new JobManager(mkdtempSync(join(tmpdir(), 'corelmcp-jobs-')), executor);
  const job = jobs.submit('synthetic', { request_id: 'pending' });
  await Promise.resolve();
  jobs.close();
  assert.equal(closed, false);
  assert.throws(() => jobs.submit('synthetic', {}), /завершает работу/);
  finish({ ok: true, result: { changed: true } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(closed, true);
  const saved = JSON.parse(readFileSync(job.report_path, 'utf8'));
  assert.equal(saved.status, 'succeeded');
});
test('an orphaned persisted request is unknown, never re-executed, and blocks new edits until explicit review', async t => {
  let executions = 0;
  const root = mkdtempSync(join(tmpdir(), 'corelmcp-orphan-'));
  const jobs = new JobManager(root, { run: async () => { executions++; return { ok: true }; }, close() {} });
  const job = jobs.submit('synthetic', { request_id: 'once' });
  await jobs.wait(job.job_id, 1);
  for (const orphanStatus of ['running', 'timed_out']) {
    const saved = JSON.parse(readFileSync(job.report_path, 'utf8'));
    saved.owner_pid = 2147483647; saved.owner_session = 'previous'; saved.status = orphanStatus;
    delete saved.finished_at;
    writeFileSync(job.report_path, JSON.stringify(saved));
    const repeated = jobs.submit('synthetic', { request_id: 'once' });
    assert.equal(repeated.status, 'unknown');
    assert.equal(repeated.error.code, 'OWNER_LOST');
    assert(repeated.finished_at);
    assert.equal(executions, 1);
    const persisted = JSON.parse(readFileSync(job.report_path, 'utf8'));
    assert.equal(persisted.status, 'unknown');
    assert.equal(persisted.error.code, 'OWNER_LOST');
    assert.equal(persisted.finished_at, repeated.finished_at);
    assert.equal(jobs.get(job.job_id).status, 'unknown');
  }
  // A new request id, a new manager and a new chat/session model cannot clear the barrier by themselves.
  for (const manager of [jobs, new JobManager(root, { run: async () => { executions++; return { ok: true, cleanup: { completed: true } }; }, close() {} })]) {
    t.after(() => manager.close());
    assert.throws(
      () => manager.submit('corel_edit_text', { request_id: 'after-orphan', document_id: 'doc', page_index: 1, static_ids: [1], action: 'set_text', text: 'new' }),
      error => error.code === 'SAFETY_BARRIER' && error.message.includes(job.job_id),
    );
  }
  assert.equal(executions, 1);
  const readOnly = jobs.submit('corel_status', { request_id: 'status-while-blocked' }, { readOnly: true });
  assert.notEqual(readOnly.job_id, job.job_id);
  await jobs.wait(readOnly.job_id, 1);
  assert.equal(jobs.get(readOnly.job_id).status, 'succeeded');
  assert.equal(jobs.get(readOnly.job_id).scope, 'read_only');
  assert.equal(executions, 2);
  assert.equal(jobs.submit('synthetic', { request_id: 'once' }).status, 'unknown');
  assert.equal(executions, 2);
  const review = jobs.acknowledgeOutcome(job.job_id, 'review-job', 'Документ осмотрен оператором: частичные изменения приняты как есть.');
  assert.equal(review.result.original_outcome_preserved, true);
  assert.equal(review.result.automatic_replay_allowed, false);
  const reviewed = jobs.get(job.job_id);
  assert.equal(reviewed.status, 'unknown');
  assert.equal(reviewed.error.code, 'OWNER_LOST');
  assert.equal(reviewed.resolution.kind, 'explicit_review');
  assert.equal(reviewed.resolution.note, 'Документ осмотрен оператором: частичные изменения приняты как есть.');
  const admitted = jobs.submit('corel_edit_text', { request_id: 'after-review', document_id: 'doc', page_index: 1, static_ids: [2], action: 'set_text', text: 'next' });
  await jobs.wait(admitted.job_id, 1);
  assert.equal(jobs.get(admitted.job_id).status, 'succeeded');
  assert.equal(executions, 3);
});

test('a persisted in-flight owner from an old session in the same process is not mistaken for alive', async t => {
  const root = mkdtempSync(join(tmpdir(), 'corelmcp-reused-pid-'));
  const jobs = new JobManager(root, { async run() { return { ok: true, cleanup: { completed: true } }; }, close() {} });
  t.after(() => jobs.close());
  const original = jobs.submit('synthetic', { request_id: 'reused-pid' });
  await jobs.wait(original.job_id, 1);
  const saved = JSON.parse(readFileSync(original.report_path, 'utf8'));
  saved.owner_pid = process.pid; saved.owner_session = 'old-session'; saved.status = 'timed_out';
  writeFileSync(original.report_path, JSON.stringify(saved));
  const restarted = new JobManager(root, { async run() { throw new Error('must not execute'); }, close() {} });
  t.after(() => restarted.close());
  const recovered = restarted.get(original.job_id);
  assert.equal(recovered.status, 'unknown');
  assert.equal(recovered.error.code, 'OWNER_LOST');
  assert.equal(JSON.parse(readFileSync(original.report_path, 'utf8')).status, 'unknown');
  assert.equal(restarted.submit('synthetic', { request_id: 'reused-pid' }).status, 'unknown');
});

test('cleanup incomplete and explicitly applied partial failures are unsafe unknown outcomes and never replay', async t => {
  const outcomes = [
    { label: 'cleanup', args: { request_id: 'unsafe-cleanup' }, result: { ok: true, result: { applied: true, partial: true }, cleanup: { completed: false, errors: [{ step: 'restore', code: 'CLEANUP_FAILED' }] } }, code: 'CLEANUP_INCOMPLETE' },
    { label: 'applied', args: { request_id: 'unsafe-applied' }, result: { ok: false, error: { code: 'PARTIAL_DRAWING_FAILED', stage: 'native_applying', message: 'Подтверждена только часть изменений', applied: true }, result: { partial: true, created_static_ids: [41] }, cleanup: { completed: true } }, code: 'PARTIAL_DRAWING_FAILED' },
    { label: 'cleanup-error', args: { request_id: 'unsafe-cleanup-error' }, result: { ok: false, error: { code: 'CLEANUP_FAILED', stage: 'cleanup', message: 'Состояние не восстановлено' }, cleanup: { completed: false } }, code: 'CLEANUP_FAILED' },
  ];
  for (const entry of outcomes) {
    const root = mkdtempSync(join(tmpdir(), `corelmcp-unsafe-${entry.label}-`));
    let executions = 0;
    const result = structuredClone(entry.result);
    const jobs = new JobManager(root, { async run() { executions++; return result; }, close() {} });
    t.after(() => jobs.close());
    const first = jobs.submit('corel_create_batch', entry.args);
    await jobs.wait(first.job_id, 1);
    const report = jobs.get(first.job_id);
    assert.equal(report.status, 'unknown', entry.label);
    assert.equal(report.error.code, entry.code, entry.label);
    assert(report.warnings.some(warning => /небезопас|повтор/u.test(warning)), entry.label);
    if (entry.label === 'cleanup') { assert.equal(report.cleanup.completed, false); assert.equal(report.error.applied, true); }
    if (entry.label === 'applied') { assert.equal(report.cleanup.completed, true); assert.equal(report.error.applied, true); assert.deepEqual(report.result, { partial: true, created_static_ids: [41] }); }
    if (entry.label === 'cleanup-error') assert.equal(report.cleanup.completed, false);
    const repeated = jobs.submit('corel_create_batch', entry.args);
    assert.equal(repeated.job_id, first.job_id);
    assert.equal(repeated.status, 'unknown');
    assert.equal(executions, 1, entry.label);
  }
});

test('same request id is single-flight and different arguments conflict without dispatch', async t => {
  let finish;
  let executions = 0;
  const jobs = new JobManager(mkdtempSync(join(tmpdir(), 'corelmcp-single-flight-')), {
    run: () => { executions++; return new Promise(resolve => { finish = resolve; }); }, close() {}
  });
  t.after(() => { finish?.({ ok: true }); jobs.close(); });
  const args = { request_id: 'single-flight', value: 1 };
  const first = jobs.submit('synthetic', args);
  const same = jobs.submit('synthetic', { ...args });
  assert.equal(same.job_id, first.job_id);
  assert.equal(same.status, 'running');
  assert.throws(() => jobs.submit('synthetic', { ...args, value: 2 }), error => error.code === 'REQUEST_ID_CONFLICT');
  assert.throws(() => jobs.submit('other_tool', args), error => error.code === 'REQUEST_ID_CONFLICT');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(executions, 1);
  assert.throws(() => jobs.submit('synthetic', { request_id: 'another-while-busy' }), /занят заданием/);
  finish({ ok: true, result: { observed: 1 }, cleanup: { completed: true } });
  await jobs.wait(first.job_id, 1);
  assert.equal(jobs.get(first.job_id).status, 'succeeded');
  const repeated = jobs.submit('synthetic', args);
  assert.equal(repeated.job_id, first.job_id);
  assert.equal(repeated.status, 'succeeded');
  assert.equal(executions, 1);
});
test('report and log failures keep the in-memory outcome and release the busy slot', async () => {
  let finish, progress;
  const root = mkdtempSync(join(tmpdir(), 'corelmcp-io-'));
  const executor = { run: (_job, _args, update) => new Promise(resolve => { finish = resolve; progress = update; }), close() {} };
  const jobs = new JobManager(root, executor);
  const job = jobs.submit('synthetic', { request_id: 'io-once' });
  await Promise.resolve();
  // Simulate storage becoming unwritable after dispatch without changing ACLs.
  for (const path of [job.log_path, job.report_path]) { rmSync(path); mkdirSync(path); }
  progress('executing');
  assert.equal(jobs.get(job.job_id).stage, 'executing');
  assert.throws(() => jobs.submit('synthetic', {}), /занят заданием/);
  finish({ ok: true, result: { changed: true } });
  await new Promise(resolve => setTimeout(resolve, 20));
  const completed = jobs.get(job.job_id);
  assert.equal(completed.status, 'succeeded');
  assert(completed.warnings.some(warning => warning.includes('сохранить отчёт')));
  assert.equal(jobs.submit('synthetic', { request_id: 'io-once' }).job_id, job.job_id);
  const next = jobs.submit('synthetic', {});
  await Promise.resolve(); finish({ ok: true });
  await jobs.wait(next.job_id, 1);
  jobs.close();
});

test('an acknowledgement that cannot be persisted leaves the safety barrier in place', async t => {
  let calls = 0;
  let finish;
  const root = mkdtempSync(join(tmpdir(), 'corelmcp-review-io-'));
  const jobs = new JobManager(root, {
    run: async () => { calls++; return new Promise(resolve => { finish = resolve; }); },
    close() {},
  });
  t.after(() => { finish?.({ ok: true }); jobs.close(); });
  const blocked = jobs.submit('synthetic', { request_id: 'partial-once' });
  await Promise.resolve();
  // The partial result exists in memory, but storage becomes unavailable before its report is saved.
  rmSync(blocked.report_path);
  mkdirSync(blocked.report_path);
  finish({ ok: true, result: { partial: true, created_static_ids: [7] }, cleanup: { completed: true } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(jobs.get(blocked.job_id).status, 'succeeded');
  assert.equal(jobs.get(blocked.job_id).result.partial, true);
  assert.throws(
    () => jobs.acknowledgeOutcome(blocked.job_id, 'review-io', 'Проверено вручную.'),
    error => error.code === 'REVIEW_NOT_PERSISTED',
  );
  assert.equal(jobs.get(blocked.job_id).resolution, undefined);
  assert.throws(() => jobs.submit('synthetic', { request_id: 'after-failed-review-io' }), error => error.code === 'SAFETY_BARRIER');
  assert.equal(calls, 1);
});

test('a completed request is visible to a second manager with the same identity and rejects changed parameters', async t => {
  let calls = 0;
  const root = mkdtempSync(join(tmpdir(), 'corelmcp-shared-complete-'));
  const executor = { run: async () => { calls++; return { ok: true, result: { changed: true }, cleanup: { completed: true } }; }, close() {} };
  const first = new JobManager(root, executor);
  const second = new JobManager(root, executor);
  t.after(() => { first.close(); second.close(); });
  const args = { request_id: 'pilot-once', value: 1 };
  const original = first.submit('synthetic', args);
  await first.wait(original.job_id, 1);
  assert.equal(second.get(original.job_id).status, 'succeeded');
  assert.equal(second.submit('synthetic', args).job_id, original.job_id);
  assert.throws(() => second.submit('synthetic', { ...args, value: 2 }), error => error.code === 'REQUEST_ID_CONFLICT');
  assert.equal(calls, 1);
  const next = second.submit('synthetic', { request_id: 'pilot-next', value: 2 });
  await second.wait(next.job_id, 1);
  assert.equal(second.get(next.job_id).status, 'succeeded');
  assert.equal(calls, 2);
});

test('a lost reply before the caller receives job_id recovers the same in-flight job from another manager without replay', async t => {
  let finish;
  let calls = 0;
  const root = mkdtempSync(join(tmpdir(), 'corelmcp-lost-reply-'));
  const executor = {
    run: () => {
      calls++;
      if (calls === 1) return new Promise(resolve => { finish = resolve; });
      return Promise.resolve({ ok: true, cleanup: { completed: true } });
    },
    close() {},
  };
  const first = new JobManager(root, executor);
  const second = new JobManager(root, executor);
  t.after(() => { finish?.({ ok: true }); first.close(); second.close(); });
  const args = { request_id: 'lost-before-id', value: 1 };
  const original = first.submit('corel_edit_text', args);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  const probed = second.submit('corel_edit_text', args);
  assert.equal(probed.job_id, original.job_id);
  assert.equal(probed.status, 'running');
  assert.equal(second.get(original.job_id).status, 'running');
  assert.throws(() => second.submit('corel_edit_text', { ...args, value: 2 }), error => error.code === 'REQUEST_ID_CONFLICT');
  assert.equal(calls, 1);
  finish({ ok: true, result: { changed: true }, cleanup: { completed: true } });
  const completed = await second.wait(original.job_id, 1);
  assert.equal(completed.status, 'succeeded');
  assert.equal(second.submit('corel_edit_text', args).job_id, original.job_id);
  assert.equal(calls, 1);
});

test('failed with confirmed applied=false admits the next edit, while missing applied or partial result requires explicit review', async t => {
  const cases = [
    { label: 'confirmed-not-applied', expected: 'failed', result: { ok: false, error: { code: 'VBA_COMPILE_ERROR', stage: 'compiling', message: 'Код не исполнялся', applied: false }, cleanup: { completed: true } } },
    { label: 'missing-applied', expected: 'failed', result: { ok: false, error: { code: 'LEGACY_FAILURE', stage: 'native_applying', message: 'Неизвестно, применены ли изменения' }, cleanup: { completed: true } } },
    { label: 'not-applied-without-confirmed-recovery', expected: 'failed', result: { ok: false, error: { code: 'VBA_COMPILE_ERROR', stage: 'compiling', message: 'Код не исполнялся', applied: false } } },
    { label: 'partial-success-result', expected: 'succeeded', result: { ok: true, result: { partial: true, created_static_ids: [7] }, cleanup: { completed: true } } },
  ];
  for (const entry of cases) {
    const root = mkdtempSync(join(tmpdir(), `corelmcp-failed-${entry.label}-`));
    let calls = 0;
    const executor = { run: async () => { calls++; return calls === 1 ? structuredClone(entry.result) : { ok: true, cleanup: { completed: true } }; }, close() {} };
    const jobs = new JobManager(root, executor);
    t.after(() => jobs.close());
    const first = jobs.submit('synthetic', { request_id: `first-${entry.label}` });
    const outcome = await jobs.wait(first.job_id, 1);
    assert.equal(outcome.status, entry.expected);
    if (entry.label === 'confirmed-not-applied') {
      const next = jobs.submit('synthetic', { request_id: 'next-after-not-applied' });
      await jobs.wait(next.job_id, 1);
      assert.equal(jobs.get(next.job_id).status, 'succeeded');
      assert.equal(calls, 2);
    } else {
      assert.throws(() => jobs.submit('synthetic', { request_id: `blocked-${entry.label}` }), error => error.code === 'SAFETY_BARRIER');
      assert.equal(calls, 1);
      const reviewed = jobs.acknowledgeOutcome(first.job_id, `review-${entry.label}`, 'Состояние проверено вручную.');
      assert.equal(reviewed.result.original_outcome_preserved, true);
      const next = jobs.submit('synthetic', { request_id: `allowed-${entry.label}` });
      await jobs.wait(next.job_id, 1);
      assert.equal(calls, 2);
    }
  }
});
