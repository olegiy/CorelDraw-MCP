import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AutomationFailure, type Arguments, type Executor, type Job, type JobResolution } from './types.js';
import { assertNoLinks } from './artifacts.js';
import { isJobId } from './job-id.js';
import { toolDefinitions } from './tools.js';
import { analyzeCdr } from './cdr-analysis.js';
import { VERSION } from './version.js';
import { mergeObserverSummary, safeObserverSummary } from './historical-reports.js';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
export class JobManager {
  get backend(): 'csharp' { return 'csharp'; }
  readonly session = randomUUID();
  private static readonly liveSessions = new Set<string>();
  private active: Job | undefined;
  private unpersisted = new Map<string, Job>();
  private closing = false;
  constructor(
    readonly root: string,
    private executor: Executor,
    private defaultDeadlineMs = 600_000,
  ) {
    assertNoLinks(root);
    mkdirSync(root, { recursive: true });
    JobManager.liveSessions.add(this.session);
  }
  /** A known request id returns its original job; a different fingerprint is a conflict. */
  private existingJob(jobId: string, fingerprint: string, hint = ''): Job | undefined {
    const inMemory = this.unpersisted.get(jobId);
    if (inMemory) return this.verifyFingerprint(inMemory, fingerprint, hint);
    if (!existsSync(join(this.root, jobId, 'report.json'))) return undefined;
    return this.verifyFingerprint(this.get(jobId), fingerprint, hint);
  }
  private verifyFingerprint(job: Job, fingerprint: string, hint: string): Job {
    if (job.fingerprint !== fingerprint)
      throw new AutomationFailure('REQUEST_ID_CONFLICT', `Этот request_id уже связан с другими параметрами.${hint}`);
    return structuredClone(job);
  }
  private reserve(directory: string): void {
    try {
      mkdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new AutomationFailure('BUSY', 'Запрос уже регистрируется; повторите тот же request_id.');
      throw error;
    }
  }
  private makeJob(
    jobId: string,
    tool: string,
    fingerprint: string,
    { requestId, local = false, readOnly = false, deadlineMs = 0 }: { requestId?: string | undefined; local?: boolean; readOnly?: boolean; deadlineMs?: number },
  ): Job {
    const startedAt = new Date().toISOString();
    const directory = join(this.root, jobId);
    return {
      job_id: jobId,
      owner_pid: process.pid,
      owner_session: this.session,
      ...(requestId ? { request_id: requestId } : {}),
      fingerprint,
      tool,
      scope: local ? 'local' : readOnly ? 'read_only' : 'mutate',
      status: 'running',
      stage: local ? 'local' : 'starting',
      started_at: startedAt,
      deadline_at: local ? startedAt : new Date(Date.now() + deadlineMs).toISOString(),
      deadline_exceeded: false,
      run_directory: directory,
      report_path: join(directory, 'report.json'),
      log_path: join(directory, 'run.log'),
      artifacts: [],
      warnings: [],
      ...(local ? { cleanup: { completed: true, errors: [] } } : {}),
      versions: { server: VERSION, node: process.versions.node },
    };
  }
  submitLocal(
    tool: string,
    args: Arguments,
    handler: (job: Job) => { result?: unknown; error?: Job['error']; warnings?: string[] },
  ): Job {
    if (this.closing) throw new AutomationFailure('SHUTTING_DOWN', 'Сервер завершает работу.');
    assertNoLinks(this.root);
    const requestId = typeof args.request_id === 'string' ? args.request_id : undefined;
    if (!requestId)
      throw new AutomationFailure('REQUEST_ID_REQUIRED', 'Локальная операция требует request_id.');
    const fingerprint = digest(canonical({ tool, args }));
    const jobId = `req-${digest(requestId)}`;
    const existing = this.existingJob(jobId, fingerprint);
    if (existing) return existing;
    this.reserve(join(this.root, jobId));
    const job = this.makeJob(jobId, tool, fingerprint, { requestId, local: true });
    this.save(job);
    try {
      const outcome = handler(job);
      job.status = outcome.error ? 'failed' : 'succeeded';
      job.stage = outcome.error?.stage ?? 'completed';
      if (outcome.result !== undefined) job.result = outcome.result;
      if (outcome.error) job.error = outcome.error;
      job.warnings.push(...(outcome.warnings ?? []));
    } catch (error) {
      job.status = 'failed';
      job.error = {
        code: error instanceof AutomationFailure ? error.code : 'LOCAL_OPERATION_FAILED',
        stage: 'local',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    job.finished_at = new Date().toISOString();
    this.record(job, `Завершено: ${job.status}`);
    return structuredClone(job);
  }
  private save(job: Job): void {
    const temporary = `${job.report_path}.${this.session}.tmp`;
    writeFileSync(temporary, JSON.stringify(job, null, 2), 'utf8');
    renameSync(temporary, job.report_path);
  }
  private log(job: Job, message: string): void {
    appendFileSync(job.log_path, `${new Date().toISOString()} ${message}\n`, 'utf8');
  }
  private record(job: Job, message: string): void {
    const warn = (kind: string, error: unknown) => {
      const warning = `${kind}: ${error instanceof Error ? error.message : String(error)}`;
      if (!job.warnings.includes(warning)) job.warnings.push(warning);
    };
    try {
      this.log(job, message);
    } catch (error) {
      warn('Не удалось записать журнал задания', error);
    }
    try {
      this.save(job);
      this.unpersisted.delete(job.job_id);
    } catch (error) {
      warn('Не удалось сохранить отчёт; опросите этот сервер до перезапуска', error);
      this.unpersisted.set(job.job_id, job);
    }
  }
  submit(tool: string, args: Arguments, options: { readOnly?: boolean } = {}): Job {
    assertNoLinks(this.root);
    if (this.closing) throw new AutomationFailure('SHUTTING_DOWN', 'Сервер завершает работу.');
    const readOnly = options.readOnly === true;
    if (tool === 'corel_preview' && typeof args.compare_job_id === 'string') {
      const previous = this.get(args.compare_job_id);
      const result = previous.result as Record<string, unknown> | undefined;
      const path = join(this.root, args.compare_job_id, 'preview.png');
      if (previous.job_id !== args.compare_job_id || previous.tool !== 'corel_preview' ||
          previous.status !== 'succeeded' || previous.cleanup?.completed !== true || previous.details_pruned ||
          result?.path !== path || !previous.artifacts.includes(path) || typeof result.png_sha256 !== 'string' ||
          typeof result.width_mm !== 'number' || typeof result.height_mm !== 'number')
        throw new AutomationFailure('INVALID_PREVIEW_REFERENCE', 'Нужно готовое превью CorelDRAW с размерами и контрольной суммой.');
      args = { ...args, reference: { sha256: result.png_sha256, width_mm: result.width_mm, height_mm: result.height_mm } };
    }
    const requestId = typeof args.request_id === 'string' ? args.request_id : undefined;
    const fingerprint = digest(canonical({ tool, args }));
    const jobId = requestId ? `req-${digest(requestId)}` : randomUUID();
    const existing = this.existingJob(jobId, fingerprint, ' Используйте исходные параметры или новый ID.');
    if (existing) return existing;
    if (readOnly) return this.startJob(jobId, tool, args, fingerprint, requestId, true);
    return this.withAdmissionLock(() => {
      // Recheck under the cross-process lock: another owner may have just registered or completed work.
      const raced = this.existingJob(jobId, fingerprint, ' Используйте исходные параметры или новый ID.');
      if (raced) return raced;
      if (existsSync(join(this.root, jobId)))
        throw new AutomationFailure('BUSY', 'Запрос регистрируется другим процессом; повторите тот же request_id.');
      if (this.active)
        throw new AutomationFailure('BUSY', `CorelDRAW занят заданием ${this.active.job_id}; сначала опросите corel_get_job.`);
      this.assertWriteAdmitted();
      return this.startJob(jobId, tool, args, fingerprint, requestId, false);
    });
  }
  /** Only ESRCH proves a process is gone. In-process sessions are checked against the live registry. */
  private processGone(pid: number, session: unknown): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;
    if (pid === process.pid) return typeof session !== 'string' || !JobManager.liveSessions.has(session);
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }
  private scopeOf(job: Job): 'mutate' | 'read_only' | 'local' {
    if (job.scope === 'mutate' || job.scope === 'read_only' || job.scope === 'local') return job.scope;
    const definition = toolDefinitions[job.tool];
    if (definition?.local) return 'local';
    if (definition?.readOnly) return 'read_only';
    return 'mutate';
  }
  private writeBlockReason(job: Job): string | undefined {
    if (this.scopeOf(job) !== 'mutate') return undefined;
    if (job.resolution?.kind === 'explicit_review' && typeof job.resolution.at === 'string' && typeof job.resolution.note === 'string')
      return undefined;
    if (job.status === 'running' || job.status === 'timed_out' || !job.finished_at) return 'UNFINISHED';
    if (job.cleanup?.completed === false) return 'CLEANUP_INCOMPLETE';
    if (job.status === 'unknown') return 'UNKNOWN_OUTCOME';
    const result = job.result;
    if (result && typeof result === 'object' && (result as Record<string, unknown>).partial === true) return 'PARTIAL_RESULT';
    if (job.status === 'failed' && (job.error?.applied !== false || job.cleanup?.completed !== true))
      return 'APPLIED_OR_RECOVERY_UNCONFIRMED';
    return undefined;
  }
  /** Reports are authoritative; no timer, restart or new request id can clear an unreviewed unsafe outcome. */
  private writeBlockers(): { job_id: string; status: string; reason: string }[] {
    const blockers: { job_id: string; status: string; reason: string }[] = [];
    for (const id of readdirSync(this.root).filter(isJobId).sort()) {
      try {
        const job = this.get(id);
        const reason = this.writeBlockReason(job);
        if (reason) blockers.push({ job_id: id, status: job.status, reason });
      } catch (error) {
        blockers.push({
          job_id: id,
          status: 'unreadable',
          reason: error instanceof AutomationFailure ? error.code : 'REPORT_UNREADABLE',
        });
      }
    }
    return blockers;
  }
  private assertWriteAdmitted(): void {
    const blockers = this.writeBlockers();
    if (!blockers.length) return;
    const summary = blockers.slice(0, 5).map(item => `${item.job_id} (${item.status}/${item.reason})`).join(', ');
    const more = blockers.length > 5 ? ` и ещё ${blockers.length - 5}` : '';
    throw new AutomationFailure(
      'SAFETY_BARRIER',
      `Новая правка заблокирована до разбора прежнего исхода: ${summary}${more}. Новый request_id не снимает запрет. Проверьте исход через corel_get_job; unknown/failed без подтверждённого applied=false допускается только после явного разбора через corel_acknowledge_outcome.`,
    );
  }
  private withAdmissionLock<T>(action: () => T): T {
    const lock = join(this.root, '.write-admission.lock');
    const ownerFile = join(lock, 'owner.json');
    for (let attempt = 0; attempt < 4; attempt++) {
      assertNoLinks(lock);
      try {
        mkdirSync(lock);
        writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, session: this.session, at: new Date().toISOString() }), 'utf8');
        try {
          return action();
        } finally {
          rmSync(lock, { recursive: true, force: true });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        let owner: { pid?: number; session?: string } | undefined;
        try {
          owner = JSON.parse(readFileSync(ownerFile, 'utf8')) as { pid?: number; session?: string };
        } catch {
          try {
            if (Date.now() - statSync(lock).mtimeMs < 5000) throw new AutomationFailure('ADMISSION_BUSY', 'Другое задание регистрируется; повторите тот же request_id.');
          } catch (statError) {
            if (statError instanceof AutomationFailure) throw statError;
          }
          try { rmSync(lock, { recursive: true, force: true }); } catch { /* another process reclaimed it first */ }
          continue;
        }
        if (owner && !this.processGone(Number(owner.pid), owner.session)) {
          throw new AutomationFailure('ADMISSION_BUSY', 'Другое задание регистрируется; повторите тот же request_id.');
        }
        try { rmSync(lock, { recursive: true, force: true }); } catch { /* another process reclaimed it first */ }
      }
    }
    throw new AutomationFailure('ADMISSION_BUSY', 'Не удалось получить локальное разрешение на регистрацию; повторите тот же request_id.');
  }
  /** Explicit operator/agent review after inspecting CorelDRAW; never changes the original outcome or re-executes it. */
  acknowledgeOutcome(jobId: string, acknowledgmentJobId: string, note: string): { result: Record<string, unknown> } {
    if (!isJobId(jobId)) throw new AutomationFailure('INVALID_JOB_ID', 'Используйте job_id, возвращённый операцией.');
    const target = this.get(jobId);
    const reason = this.writeBlockReason(target);
    if (!reason) throw new AutomationFailure('NOT_REVIEWABLE', 'Задание не удерживает запрет правок.');
    if (reason === 'UNFINISHED') throw new AutomationFailure('JOB_STILL_ACTIVE', 'Исход ещё не завершён; дождитесь отчёта или потери владельца.');
    if (!note.trim()) throw new AutomationFailure('REVIEW_NOTE_REQUIRED', 'Опишите, что именно проверено перед снятием запрета.');
    const resolution: JobResolution = {
      kind: 'explicit_review',
      at: new Date().toISOString(),
      note: note.trim(),
      acknowledged_by_job_id: acknowledgmentJobId,
    };
    target.resolution = resolution;
    this.record(target, 'Явный разбор исхода: проверка состояния подтверждена, автоматический повтор запрещён.');
    if (this.unpersisted.has(target.job_id)) {
      // An unacknowledged on-disk report must not be unlocked by an in-memory-only resolution.
      delete target.resolution;
      throw new AutomationFailure('REVIEW_NOT_PERSISTED', 'Не удалось надёжно сохранить разбор; запись остаётся заблокированной.');
    }
    return {
      result: {
        job_id: target.job_id,
        status: target.status,
        risk_reason: reason,
        resolution,
        original_outcome_preserved: true,
        automatic_replay_allowed: false,
      },
    };
  }
  private startJob(jobId: string, tool: string, args: Arguments, fingerprint: string, requestId: string | undefined, readOnly: boolean): Job {
    const directory = join(this.root, jobId);
    if (this.active)
      throw new AutomationFailure('BUSY', `CorelDRAW занят заданием ${this.active.job_id}; сначала опросите corel_get_job.`);
    this.reserve(directory);
    const deadline =
      typeof args.deadline_seconds === 'number' ? args.deadline_seconds * 1000 : this.defaultDeadlineMs;
    const job = this.makeJob(jobId, tool, fingerprint, { requestId, readOnly, deadlineMs: deadline });
    if (typeof args.document_id === 'string' && args.document_id.length <= 256) job.document_id = args.document_id;
    if (typeof args.page_id === 'string' && args.page_id.length <= 256) job.page_id = args.page_id;
    if (typeof args.page_index === 'number' && Number.isInteger(args.page_index) && args.page_index >= 0) job.page_index = args.page_index;
    try {
      writeFileSync(join(directory, 'request.json'), JSON.stringify({ tool, args }, null, 2), 'utf8');
      this.log(job, `Отправлено: ${tool}`);
      this.save(job);
    } catch (error) {
      job.status = 'failed';
      job.stage = 'registering';
      job.finished_at = new Date().toISOString();
      job.error = {
        code: 'ARTIFACT_IO_ERROR',
        stage: job.stage,
        message: `COM-операция не запущена: ${error instanceof Error ? error.message : String(error)}`,
        applied: false,
      };
      this.record(job, 'Регистрация завершилась до запуска операции.');
      return structuredClone(job);
    }
    this.active = job;
    const timer = setTimeout(() => {
      job.status = 'timed_out';
      job.deadline_exceeded = true;
      job.warnings.push('Срок истёк. COM-вызов ещё может выполняться; не повторяйте операцию.');
      this.record(job, 'Срок истёк; исполнитель остаётся занят.');
    }, deadline);
    const progress = (stage: string) => {
      job.stage = stage;
      this.record(job, stage);
    };
    void Promise.resolve()
      .then(() => tool === 'corel_analyze_cdr'
        ? analyzeCdr(job, args, progress)
        : this.executor.run(job, args, progress))
      .then((result) => {
        const cleanupIncomplete = result.cleanup?.completed === false;
        const outcomeUnsafe =
          result.error?.code === 'NATIVE_OUTCOME_UNKNOWN' ||
          result.error?.applied === true ||
          cleanupIncomplete;
        job.status = result.ok && !cleanupIncomplete ? 'succeeded' : outcomeUnsafe ? 'unknown' : 'failed';
        job.stage = result.ok && !cleanupIncomplete
          ? 'completed'
          : (result.error?.stage ?? (cleanupIncomplete ? 'cleanup_incomplete' : job.stage));
        if (result.result !== undefined) job.result = result.result;
        if (result.error) job.error = result.error;
        if (result.cleanup) job.cleanup = result.cleanup;
        if (result.ok && cleanupIncomplete)
          job.error = {
            code: 'CLEANUP_INCOMPLETE',
            stage: job.stage,
            message:
              'Действие завершилось, но восстановление состояния CorelDRAW не подтверждено. Исход небезопасен; автоматически повторять действие нельзя.',
            applied: true,
          };
        if (!result.ok && result.error?.applied === true)
          job.warnings.push(
            'Подтверждены частичные изменения документа. Исход небезопасен; автоматически повторять действие или использовать новый request_id без проверки состояния нельзя.',
          );
        if (cleanupIncomplete)
          job.warnings.push(
            'Очистка состояния не завершена. Результат помечен unknown как небезопасный; автоматически повторять действие нельзя.',
          );
        if (result.compiler_location !== undefined) job.compiler_location = result.compiler_location;
        if (result.versions) job.versions = { ...(job.versions ?? {}), ...result.versions };
        job.artifacts = result.artifacts ?? [];
        job.warnings.push(...(result.warnings ?? []));
        const summary = mergeObserverSummary(job.vba_observer, safeObserverSummary(result.vba_observer, job.run_directory));
        if (summary) job.vba_observer = summary;
      })
      .catch((error) => {
        job.status = 'unknown';
        job.error = {
          code: 'EXECUTOR_LOST',
          stage: job.stage,
          message: `${error instanceof Error ? error.message : String(error)}. Проверьте CorelDRAW перед повтором с новым request_id.`,
        };
      })
      .finally(() => {
        clearTimeout(timer);
        job.finished_at = new Date().toISOString();
        this.record(job, `Завершено: ${job.status}`);
        this.active = undefined;
        if (this.closing) {
          this.executor.close();
          JobManager.liveSessions.delete(this.session);
        }
      });
    return structuredClone(job);
  }
  /** Only ESRCH proves that the persisted owner is gone; permission and unknown errors stay conservative. */
  private ownerIsGone(job: Job): boolean {
    if (job.owner_session === this.session) return false;
    return this.processGone(job.owner_pid, job.owner_session);
  }
  private markOwnerLost(job: Job): void {
    job.status = 'unknown';
    job.error = {
      code: 'OWNER_LOST',
      stage: job.stage,
      message:
        'Владеющий сервер завершился. Исполнитель или CorelDRAW ещё могут работать; не повторяйте запрос.',
      ...(typeof job.error?.applied === 'boolean' ? { applied: job.error.applied } : {}),
    };
    job.finished_at = new Date().toISOString();
    const warning = 'Владелец задания потерян; исход неизвестен, автоматический повтор запрещён.';
    if (!job.warnings.includes(warning)) job.warnings.push(warning);
    // Persist OWNER_LOST on first observation so later polls return the same safe, auditable outcome.
    this.record(job, 'Владелец задания потерян; исход неизвестен. Автоматический повтор запрещён.');
  }
  get(jobId: string): Job {
    if (!isJobId(jobId))
      throw new AutomationFailure('INVALID_JOB_ID', 'Используйте job_id, возвращённый операцией.');
    if (this.active?.job_id === jobId) return structuredClone(this.active);
    const unpersisted = this.unpersisted.get(jobId);
    if (unpersisted) return structuredClone(unpersisted);
    const file = join(this.root, jobId, 'report.json');
    assertNoLinks(file);
    if (!existsSync(file)) throw new AutomationFailure('JOB_NOT_FOUND', `Неизвестное задание: ${jobId}`);
    const job = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Job;
    if (['running', 'timed_out'].includes(job.status) && this.ownerIsGone(job)) this.markOwnerLost(job);
    return job;
  }
  async wait(jobId: string, seconds: number): Promise<Job> {
    const until = Date.now() + seconds * 1000;
    let job = this.get(jobId);
    while (['running'].includes(job.status) && Date.now() < until) {
      await delay(Math.min(150, Math.max(1, until - Date.now())));
      job = this.get(jobId);
    }
    return job;
  }
  close(): void {
    this.closing = true;
    // Let an in-flight COM mutation finish and persist its report even after stdin EOF.
    if (!this.active) {
      this.executor.close();
      JobManager.liveSessions.delete(this.session);
    }
  }
}
