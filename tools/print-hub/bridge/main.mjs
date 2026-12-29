import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { writeFile, mkdir } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AnalysisError, analyzeSource } from './analysis.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const requestSchema = z.strictObject({
  version: z.literal(1), requestId: z.string().regex(/^[a-f0-9]{32}$/),
  orderId: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/), revision: z.number().int().positive(),
  kind: z.literal('analyze'),
  payload: z.strictObject({
    paths: z.array(z.string().regex(/^[a-z]:[\\/][^:*?"<>|\x00-\x1f]+\.cdr$/i)).min(1),
  }),
});

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const first = await input[Symbol.asyncIterator]().next();
input.close();
process.stdin.pause();
const parsed = requestSchema.safeParse(first.done ? null : JSON.parse(first.value));
const directory = process.argv[2];
if (!parsed.success || !directory || !win32.isAbsolute(directory)) {
  console.error('Неверный запрос адаптера Print Hub.');
  process.exitCode = 1;
} else {
  const { payload, ...identity } = parsed.data;
  async function emit(event, data) {
    if (!process.stdout.write(JSON.stringify({ ...identity, event, data }) + '\n'))
      await once(process.stdout, 'drain');
  }
  const client = new Client({ name: 'Print Hub', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(root, 'dist', 'index.js')], cwd: root, stderr: 'pipe',
    env: { ...process.env, CORELDRAW_MCP_RUNS: join(directory, 'runs'), CORELDRAW_MCP_EXECUTION_MODE: 'csharp' },
  });
  transport.stderr?.pipe(process.stderr, { end: false });
  let completed = 0;
  let jobId;
  try {
    try { await client.connect(transport); }
    catch { throw new AnalysisError('BRIDGE_CONNECT', 'Не удалось подключить локальный CorelDRAW MCP. Проверьте сборку и Node.js 24.'); }
    await mkdir(join(directory, 'snapshots'));
    const files = [];
    for (const path of payload.paths) {
      jobId = undefined;
      await emit('progress', { phase: 'reading', completed });
      const snapshot = await analyzeSource(path, { call: async (name, args) => {
        const response = await client.callTool({ name, arguments: args });
        return response.structuredContent;
      } }, async event => {
        jobId = event.jobId;
        await emit('progress', { ...event, completed });
      });
      const name = `cdr-${completed + 1}.json`;
      await writeFile(join(directory, 'snapshots', name), JSON.stringify(snapshot), { flag: 'wx' });
      completed++;
      files.push({ name, pages: snapshot.total_pages, objects: snapshot.items.length,
        warnings: snapshot.warnings.length, sourceSha256: snapshot.source_sha256 });
      await emit('progress', { phase: 'saved', completed, jobId });
    }
    await emit('result', { files });
  } catch (error) {
    await emit('error', error instanceof AnalysisError
      ? { code: error.code, message: error.message, jobId: error.jobId ?? jobId }
      : { code: 'BRIDGE_FAILED', message: 'Не удалось завершить анализ или записать снимок. Проверьте диагностику.', jobId });
  } finally {
    await client.close();
  }
}
