import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { assertNoLinks } from './artifacts.js';
import { projectCdr } from './cdr-view.js';
import { analyzeCdrSchema } from './tools.js';
import { AutomationFailure, type Arguments, type Job, type WorkerResult } from './types.js';

const cli = fileURLToPath(new URL('../tools/tracedraw/bin/tracedraw-cli.exe', import.meta.url));
const cliHash = 'b6f0fd8e6558cc34f8b31fe0846e7883b57253ce3a94ad634652f6ccfc86e59e';
const maxInput = 256 * 1024 * 1024;
const maxModel = 256 * 1024 * 1024;
const maxMetadata = 64 * 1024 * 1024;

export async function verifiedTraceDrawCli() {
  assertNoLinks(cli);
  const digest = createHash('sha256');
  try {
    for await (const chunk of createReadStream(cli)) digest.update(chunk);
  } catch {
    throw new AutomationFailure('TRACEDRAW_MISSING', 'Подготовьте TraceDraw командой npm run setup:tracedraw.');
  }
  if (digest.digest('hex') !== cliHash)
    throw new AutomationFailure('TRACEDRAW_MISMATCH', 'Контрольная сумма TraceDraw CLI 0.64.1 не совпадает.');
  return cli;
}

async function snapshot(path: string, target: string, expected?: string) {
  assertNoLinks(path);
  const input = await open(path, 'r');
  try {
    const before = await input.stat({ bigint: true });
    if (!before.isFile() || before.size <= 0 || before.size > maxInput)
      throw new AutomationFailure('CDR_SIZE', 'Нужен непустой обычный файл CDR размером до 256 МиБ.');
    const hash = createHash('sha256');
    const output = await open(target, 'wx');
    let bytes = 0;
    try {
      for await (const chunk of input.createReadStream({ autoClose: false, end: Number(before.size) - 1 })) {
        hash.update(chunk);
        await output.writeFile(chunk);
        bytes += chunk.length;
      }
    } finally {
      await output.close();
    }
    const current = await stat(path, { bigint: true });
    const sha = hash.digest('hex');
    if (before.size !== BigInt(bytes) || before.size !== current.size || before.mtimeNs !== current.mtimeNs
      || before.dev !== current.dev || before.ino !== current.ino || (expected && sha !== expected))
      throw new AutomationFailure('CDR_CHANGED', 'Файл изменился. Получите свежий анализ CDR.');
    return { source_sha256: sha, source_bytes: bytes };
  } finally {
    await input.close();
  }
}

async function convert(directory: string) {
  // Fixed filenames keep user-controlled paths and switches out of the CLI.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE|SystemDrive)$/i.test(key)));
  try {
    const { stderr } = await promisify(execFile)(cli, ['convert', 'source.cdr', 'model.tdraw'], {
      cwd: directory, windowsHide: true, shell: false, env, timeout: 120000, maxBuffer: 256 * 1024,
    });
    const warnings: string[] = [];
    if (/CutContour/i.test(stderr))
      warnings.push('Предупреждение TraceDraw о CutContour. Цвет и замкнутость линии реза проверяйте в CorelDRAW.');
    if (/bitmaps:.*sampling to/i.test(stderr))
      warnings.push('TraceDraw уменьшил разрешение растров. Для расчёта используйте геометрию в миллиметрах.');
    if (stderr.split(/\r?\n/).some(line => line.trim() && !/CutContour|bitmaps:.*sampling to/i.test(line)))
      warnings.push('При чтении CDR есть дополнительные предупреждения TraceDraw. Анализ может быть неполным.');
    return warnings;
  } catch {
    throw new AutomationFailure('TRACEDRAW_FAILED', 'TraceDraw не смог прочитать CDR в пределах лимитов.');
  }
}

// TraceDraw 0.64.1 writes a compact trailing array of base64 blobs. Keep the
// indices (shared pictures are significant), but avoid decoding huge strings
// into the JS heap. Never remove an arbitrary field or truncate a text run.
function compactBlobs(json: Buffer, withImage: boolean) {
  const marker = Buffer.from(',"blobs":[');
  const start = json.indexOf(marker);
  if (start < 0 || start >= maxMetadata || json.at(-2) !== 93 || json.at(-1) !== 125) return json;
  let read = start + marker.length, write = read;
  while (json[read] === 34) {
    const end = json.indexOf(34, read + 1);
    if (end < 0 || (json[end + 1] !== 44 && json[end + 1] !== 93))
      throw new AutomationFailure('CDR_MODEL_INVALID', 'Повреждён массив ресурсов TraceDraw.');
    if (withImage && end - read - 1 <= 14 * 1024 * 1024) {
      write += json.copy(json, write, read, end + 1);
    } else {
      json[write++] = 34;
      json[write++] = 34;
    }
    read = end + 1;
    if (json[read] !== 44) break;
    json[write++] = json[read++]!;
  }
  if (read !== json.length - 2)
    throw new AutomationFailure('CDR_MODEL_INVALID', 'Неверная структура массива ресурсов TraceDraw.');
  write += json.copy(json, write, read);
  return json.subarray(0, write);
}

function modelLimit() {
  return new AutomationFailure('CDR_MODEL_LIMIT', 'Модель TraceDraw превышает 256 МиБ.');
}

export async function readModel(directory: string, withImage = false) {
  const path = join(directory, 'model.tdraw');
  assertNoLinks(path);
  if ((await stat(path)).size > maxModel) throw modelLimit();
  const packed = await readFile(path);
  try {
    const json = packed[0] === 31 && packed[1] === 139
      ? await promisify(gunzip)(packed, { maxOutputLength: maxModel }) : packed;
    const metadata = compactBlobs(json, withImage);
    if (metadata.length > maxMetadata)
      throw new AutomationFailure('CDR_MODEL_LIMIT', 'Описание объектов и запрошенные ресурсы превышают 64 МиБ.');
    return { data: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadata)), bytes: json.length };
  } catch (error) {
    if (error instanceof AutomationFailure) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw modelLimit();
    throw new AutomationFailure('CDR_MODEL_INVALID', 'Не удалось распаковать или прочитать модель TraceDraw.');
  }
}

export async function analyzeCdr(job: Job, args: Arguments, progress: (stage: string) => void): Promise<WorkerResult> {
  let directory: string | undefined;
  const cleanup = { completed: true };
  try {
    const params = analyzeCdrSchema.parse(args);
    progress('cdr_snapshot');
    await verifiedTraceDrawCli();
    directory = await mkdtemp(join(job.run_directory, 'tracedraw-'));
    const source = await snapshot(params.path, join(directory, 'source.cdr'), params.source_sha256);
    progress('cdr_read');
    const warnings = await convert(directory);
    progress('cdr_filter');
    const model = await readModel(directory, !!params.bitmap_ref);
    const { result, image } = projectCdr(model.data, params);
    const artifacts: string[] = [];
    let path: string | undefined;
    if (image) {
      path = join(job.run_directory, 'bitmap.' + image.extension);
      await writeFile(path, image.bytes, { flag: 'wx' });
      artifacts.push(path);
    }
    return {
      ok: true, cleanup, versions: { tracedraw: '0.64.1' }, artifacts, warnings,
      result: { ...source, ...result, path, model_bytes: model.bytes,
        selection_bytes: Buffer.byteLength(JSON.stringify(result)), fidelity: 'unknown' },
    };
  } catch (error) {
    const failure = error instanceof AutomationFailure ? error
      : new AutomationFailure('CDR_ANALYSIS_FAILED', 'Проверьте доступ к файлу и формат модели TraceDraw.');
    return { ok: false, cleanup, error: {
      code: failure.code, message: failure.message, stage: job.stage, applied: false,
    } };
  } finally {
    if (directory) {
      try {
        await rm(directory, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        cleanup.completed = false;
      }
    }
  }
}
