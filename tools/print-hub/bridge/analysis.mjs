export class AnalysisError extends Error {
  constructor(code, message, jobId) {
    super(message);
    this.code = code;
    this.jobId = jobId;
  }
}

function requireComplete(condition, jobId) {
  if (!condition)
    throw new AnalysisError('INCOMPLETE_REPORT', 'MCP вернул неполные или противоречивые данные анализа.', jobId);
}

async function runAnalysis(client, args, notify) {
  let jobId;
  const uncertain = () => new AnalysisError('OUTCOME_UNCERTAIN',
    'Исход запроса MCP неизвестен. Проверьте сохранённый отчёт задания.', jobId);
  let accepted;
  try { accepted = await client.call('corel_analyze_cdr', args); }
  catch { throw uncertain(); }
  if (typeof accepted?.job_id !== 'string' || !accepted.job_id.length) {
    if (['BUSY', 'MCP_INPUT_ERROR', 'INVALID_ARGUMENTS'].includes(accepted?.error?.code))
      throw new AnalysisError(accepted.error.code, accepted.error.message ?? 'MCP отклонил запрос.');
    throw uncertain();
  }
  jobId = accepted.job_id;
  await notify({ phase: 'accepted', jobId });
  let previous;
  for (;;) {
    let report;
    try { report = await client.call('corel_get_job', { job_id: jobId, wait_seconds: 10, log_lines: 0 }); }
    catch { throw uncertain(); }
    if (report?.job_id !== jobId) throw uncertain();
    const status = report.status;
    if (report.partial || report.result?.partial || report.cleanup?.completed === false) throw uncertain();
    if (status === 'running' || status === 'timed_out') {
      if (previous !== status) await notify({ phase: status, jobId });
      previous = status;
      continue;
    }
    if (!['succeeded', 'failed'].includes(status) || report.cleanup?.completed !== true)
      throw uncertain();
    if (status === 'failed') {
      if (report.error?.applied !== false) throw uncertain();
      throw new AnalysisError(report.error.code ?? 'ANALYSIS_FAILED', report.error.message ?? 'Анализ не завершился.', jobId);
    }
    requireComplete(report.tool === 'corel_analyze_cdr' && report.result, jobId);
    return report;
  }
}

export async function analyzeSource(path, client, onJob = () => {}) {
  const jobs = [];
  const warnings = new Set();
  let sha, size, totalPages;
  async function read(args) {
    const report = await runAnalysis(client, { path, ...args, ...(sha ? { source_sha256: sha } : {}) }, onJob);
    const { result, job_id } = report;
    jobs.push(job_id);
    for (const warning of report.warnings ?? []) warnings.add(warning);
    requireComplete(typeof result.source_sha256 === 'string' && /^[a-f0-9]{64}$/.test(result.source_sha256) &&
      Number.isSafeInteger(result.source_bytes) && result.source_bytes > 0 &&
      Number.isSafeInteger(result.total_pages) && result.total_pages > 0 && Array.isArray(result.pages), job_id);
    if (sha && (sha !== result.source_sha256 || size !== result.source_bytes))
      throw new AnalysisError('CDR_CHANGED', 'CDR изменился между запросами. Создайте новую ревизию заказа.', job_id);
    requireComplete(totalPages === undefined || totalPages === result.total_pages, job_id);
    sha = result.source_sha256;
    size = result.source_bytes;
    totalPages = result.total_pages;
    return result;
  }

  const summary = await read({ detail: 'summary' });
  const pages = new Map();
  for (const page of summary.pages) {
    requireComplete(Number.isInteger(page.page_index) && page.page_index > 0 &&
      page.page_index <= totalPages && !pages.has(page.page_index), jobs.at(-1));
    pages.set(page.page_index, page);
  }
  requireComplete(summary.pages_truncated === (pages.size < totalPages), jobs.at(-1));
  for (let index = 1; index <= totalPages; index++) {
    if (pages.has(index)) continue;
    const detail = await read({ detail: 'summary', page_index: index });
    requireComplete(detail.pages.length === 1 && detail.pages[0].page_index === index, jobs.at(-1));
    pages.set(index, detail.pages[0]);
  }

  const items = [];
  const references = new Map();
  let offset = 0;
  let matched;
  do {
    const portion = await read({ detail: 'objects', include_hidden: true, offset, limit: 100 });
    const jobId = jobs.at(-1);
    requireComplete(Number.isSafeInteger(portion.matched) && portion.matched >= 0 &&
      (matched === undefined || matched === portion.matched) && portion.visited === portion.matched &&
      Array.isArray(portion.items) && offset + portion.items.length <= portion.matched, jobId);
    matched = portion.matched;
    for (const item of portion.items) {
      requireComplete(item?.ref === `td:${items.length + 1}` &&
        (item.page_index === null || pages.has(item.page_index)) &&
        (item.parent === null || references.get(item.parent)?.page_index === item.page_index) &&
        typeof item.visible === 'boolean' && typeof item.printable === 'boolean', jobId);
      references.set(item.ref, item);
      items.push(item);
    }
    const next = offset + portion.items.length;
    requireComplete(next === matched ? portion.next_offset === null
      : next > offset && portion.next_offset === next, jobId);
    offset = portion.next_offset;
  } while (offset !== null);

  const orderedPages = [...pages.values()].sort((a, b) => a.page_index - b.page_index);
  const review_items = items.filter(item => item.page_index !== null && item.visible && item.printable && !item.bounds_mm)
    .map(({ ref, page_index }) => ({ ref, page_index, reason: 'Габариты не подтверждены.' }));
  if (review_items.length)
    warnings.add(`Проверьте габариты перед расчётом. Число печатаемых объектов без надёжного измерения — ${review_items.length}.`);
  return {
    path, source_sha256: sha, source_bytes: size, total_pages: totalPages, pages: orderedPages, items,
    version_candidates: summary.version_candidates ?? [], analysis_jobs: jobs, warnings: [...warnings], review_items,
  };
}
