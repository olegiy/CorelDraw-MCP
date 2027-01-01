import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { qualify, answerSchema, versionAnswerSchema } from './decision.mjs';
import { requestSuggestions } from './provider.mjs';

const request = z.strictObject({
  version: z.literal(1), requestId: z.string().regex(/^[a-f0-9]{32}$/), orderId: z.string().min(1),
  revision: z.number().int().positive(),
  sources: z.array(z.strictObject({ path: z.string(), snapshotPath: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })).min(1),
  answers: z.array(answerSchema), versionAnswers:z.array(versionAnswerSchema),
  useModel: z.boolean().optional(),
});

let identity;
try {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const first = await input[Symbol.asyncIterator]().next();
  input.close();
  process.stdin.pause();
  const data = request.parse(JSON.parse(first.value));
  identity = { version:1, requestId:data.requestId, orderId:data.orderId, revision:data.revision };
  const files = [];
  for (const source of data.sources) {
    const snapshot = JSON.parse(await readFile(source.snapshotPath, 'utf8'));
    if (snapshot.path !== source.path || snapshot.source_sha256 !== source.sha256)
      throw Error('Снимок не соответствует источнику и контрольной сумме ревизии.');
    files.push(snapshot);
  }
  const decision = await qualify({ orderId:data.orderId, revision:data.revision, files, versionAnswers:data.versionAnswers },
    data.answers, data.useModel ? requestSuggestions : undefined, data.useModel === true);
  process.stdout.write(JSON.stringify({ ...identity, decision }) + '\n');
} catch (error) {
  const message = error.constructor === Error && !error.code ? error.message :
    'Не удалось прочитать сохранённый снимок или запрос разбора.';
  if (identity) process.stdout.write(JSON.stringify({ ...identity, error: message }) + '\n');
  else { console.error(message); process.exitCode = 1; }
}
