import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JobManager } from '../dist/jobs.js';
import { createServer } from '../dist/server.js';

const fixture = {
  async run(job, args, progress) {
    progress('fixture_running');
    if (args.text === 'lose executor') throw new Error('Synthetic executor loss');
    if (args.text === 'delay') await delay(Math.min(10000, Number(process.env.CORELDRAW_MCP_TEST_DELAY_MS) || 1400));
    if (args.text === 'fail') return { ok: false, error: { code: 'DRAWING_FAILED', stage: 'drawing', message: 'Synthetic failure', number: 123, applied: false }, cleanup: { completed: true } };
    if (args.text === 'cleanup fail') return { ok: true, result: { applied: true }, cleanup: { completed: false, errors: [{ step: 'fixture', code: 'CLEANUP_FAILED', message: 'Не удалось восстановить настройку' }] } };
    if (job.tool === 'corel_preview') {
      const path = join(job.run_directory, 'preview.png');
      writeFileSync(path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/vYEAAAAASUVORK5CYII=', 'base64'));
      return { ok: true, result: { path }, artifacts: [path] };
    }
    return { ok: true, result: { received: args, fixture: true }, cleanup: { completed: true } };
  },
  close() {},
};
const jobs = new JobManager(process.env.CORELDRAW_MCP_RUNS, fixture);
serveStdio(() => createServer(jobs));
