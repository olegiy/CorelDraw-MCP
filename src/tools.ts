import * as z from 'zod';
import { win32 } from 'node:path';
import type { Arguments } from './types.js';
import { drawingToolDefinitions } from './drawing-tools.js';
import { batchToolDefinitions } from './batch-tools.js';
import { JOB_ID_RE } from './job-id.js';

z.config(z.locales.ru());

const request = {
  request_id: z
    .string()
    .min(1)
    .max(200)
    .describe('Уникальный идентификатор операции; повторять только с теми же параметрами.'),
};
const deadline = {
  deadline_seconds: z
    .number()
    .int()
    .min(1)
    .max(3600)
    .default(600)
    .describe('Срок наблюдения, секунды. Истечение не отменяет COM-вызов и не разрешает повтор.'),
};
const document = {
  document_id: z
    .string()
    .min(1)
    .max(100)
    .describe('Точный идентификатор документа текущей сессии исполнителя.'),
};
export const absolutePath = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => win32.isAbsolute(value) && !value.includes('\0'), 'Нужен абсолютный путь Windows.');
const pageIndex = z.number().int().min(1).describe('Номер страницы с единицы; по умолчанию текущая.');
const shapeIds = z
  .array(z.number().int().positive().max(2147483647))
  .min(1)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length, 'StaticID не должны повторяться.');
const offset = z.number().int().min(0).max(10000000).default(0);
export const jobIdSchema = z.string().regex(JOB_ID_RE, 'Нужен точный job_id.');
const cdrPath = absolutePath.refine(
  value => /^[a-z]:[\\/]/i.test(value) && !/[:*?"<>|\x00-\x1f]/.test(value.slice(2)) && /\.cdr$/i.test(value),
  'Нужен путь к CDR на локальном диске Windows.',
);
const sourceHash = z.string().regex(/^[0-9a-f]{64}$/, 'Нужен source_sha256 из анализа CDR.');
export const analyzeCdrSchema = z.strictObject({
  path: cdrPath,
  source_sha256: sourceHash.optional(),
  detail: z.enum(['summary', 'objects', 'spans']).default('summary'),
  page_index: pageIndex.optional(),
  layer_name: z.string().min(1).max(256).optional(),
  object_type: z.string().regex(/^[a-z_]{1,48}$/).optional(),
  query: z.string().min(1).max(512).optional(),
  include_hidden: z.boolean().default(false),
  offset,
  limit: z.number().int().min(1).max(100).default(30),
  bitmap_ref: z.string().regex(/^td:[1-9]\d{0,6}$/).optional(),
  ...deadline,
}).refine(args => !args.bitmap_ref || args.source_sha256,
  'Для получения изображения укажите source_sha256 файла из предыдущего анализа.');

export interface Definition {
  schema: z.ZodType<Arguments>;
  description: string;
  readOnly: boolean;
  destructive?: boolean;
  local?: boolean;
  backend?: 'csharp';
}
export const toolDefinitions: Record<string, Definition> = {
  ...drawingToolDefinitions,
  ...batchToolDefinitions,
  corel_analyze_cdr: {
    schema: analyzeCdrSchema,
    readOnly: true,
    description: 'Прочитать CDR с диска через TraceDraw без COM. summary — сводка, objects — объекты и текст, spans — оформление фрагментов. Фильтры page_index, layer_name, object_type, query. Для изображения по запросу укажите bitmap_ref и source_sha256. Ссылки td: действуют только для этого снимка. Для правок откройте копию через corel_open_document и получите StaticID из corel_inspect_document. Возвращает job_id.',
  },
  corel_list_macros: {
    schema: z.strictObject({}),
    readOnly: true,
    description: 'Показать доступность зарегистрированного тестового VBA-макроса.',
  },
  corel_run_macro: {
    schema: z.strictObject({
      ...request, ...document, page_index: pageIndex,
      macro_id: z.literal('duplicate_demo'),
      static_ids: z.array(z.number().int().positive().max(2147483647)).length(1),
      parameters: z.strictObject({ count: z.number().int().min(1).max(1000) }),
      ...deadline,
    }),
    readOnly: false,
    description: 'Запустить проверенный VBA-макрос duplicate_demo для одной фигуры. Возвращает job_id.',
  },
  corel_status: {
    schema: z.strictObject({ ...deadline }),
    readOnly: true,
    description:
      'Подключиться к CorelDRAW 27: версия, состояние приложения и точные ID документов. Возвращает job_id.',
  },
  corel_inspect_document: {
    schema: z.strictObject({
      ...document,
      page_index: pageIndex.optional(),
      offset,
      limit: z.number().int().min(1).max(500).default(100),
      recursive: z.boolean().default(false),
      max_depth: z.number().int().min(1).max(32).default(8),
      max_visited: z.number().int().min(100).max(50000).default(10000),
      include_text: z.boolean().default(false),
      text_limit: z.number().int().min(1).max(10000).default(1000),
      name_filter: z.string().max(200).optional(),
      shape_types: z.array(z.number().int().min(0).max(1000)).min(1).max(100).optional(),
      static_ids: shapeIds.optional(),
      ...deadline,
    }),
    readOnly: true,
    description:
      'Ограниченная инспекция страницы и групп: StaticID, родитель, габариты, оформление, выделение. Текст только include_text=true. Возвращает job_id.',
  },
  corel_create_document: {
    schema: z.strictObject({
      ...request,
      width_mm: z.number().positive().max(100000).default(210),
      height_mm: z.number().positive().max(100000).default(297),
      ...deadline,
    }),
    readOnly: false,
    description: 'Создать несохранённый документ в миллиметрах и вернуть document_id через задание.',
  },
  corel_open_document: {
    schema: z.strictObject({
      ...request, path: absolutePath, source_sha256: sourceHash.optional(), copy_to: cdrPath.optional(), ...deadline,
    }).refine(args => (args.copy_to === undefined && args.source_sha256 === undefined)
      || (args.copy_to !== undefined && args.source_sha256 !== undefined && cdrPath.safeParse(args.path).success),
    'Для рабочей копии одновременно укажите локальный CDR, source_sha256 и copy_to.'),
    readOnly: false,
    description: 'Открыть CDR и получить document_id. Для правок по анализу передайте source_sha256 и новый путь copy_to вместе. CorelDRAW откроет проверенную копию. Возвращает job_id.',
  },
  corel_save_document: {
    schema: z.strictObject({
      ...request,
      ...document,
      path: absolutePath.optional(),
      ...deadline,
    }),
    readOnly: false,
    destructive: true,
    description: 'Сохранить точный CDR; существующий файл назначения заменяется автоматически. Возвращает job_id.',
  },
  corel_close_document: {
    schema: z.strictObject({
      ...request,
      ...document,
      discard_changes: z.boolean().default(false),
      ...deadline,
    }),
    readOnly: false,
    destructive: true,
    description: 'Закрыть точный документ; CorelDRAW не закрывается. Возвращает job_id.',
  },
  corel_export: {
    schema: z
      .strictObject({
        ...request,
        ...document,
        path: absolutePath,
        format: z.enum(['png', 'pdf', 'svg', 'jpg', 'jpeg', 'tiff', 'tif', 'ai', 'eps', 'dxf', 'plt']),
        range: z.enum(['page', 'selection', 'document']).default('page'),
        page_index: pageIndex.optional(),
        dpi: z.number().int().min(1).max(1200).default(150),
        color_mode: z.enum(['rgb', 'cmyk']).optional(),
        jpeg_compression: z.number().int().min(0).max(100).optional(),
        tiff_compression: z.enum(['lzw', 'none']).optional(),
        use_document_profile: z.boolean().optional(),
        transparent: z.boolean().optional(),
        text_mode: z.enum(['preserve', 'curves']).optional(),
        ...deadline,
      })
      .superRefine((args, ctx) => {
        const jpg = ['jpg', 'jpeg'].includes(args.format),
          tiff = ['tiff', 'tif'].includes(args.format),
        bitmap = jpg || tiff;
        if (args.range === 'document' && args.format !== 'pdf')
          ctx.addIssue({
            code: 'custom',
            path: ['range'],
            message: 'Весь документ поддерживает только PDF.',
          });
        if (args.range === 'selection' && args.format === 'pdf')
          ctx.addIssue({
            code: 'custom',
            path: ['range'],
            message: 'PDF поддерживает страницу или документ.',
          });
        if (args.jpeg_compression !== undefined && !jpg)
          ctx.addIssue({
            code: 'custom',
            path: ['jpeg_compression'],
            message: 'Сжатие JPEG задаётся только для jpg/jpeg.',
          });
        if (args.tiff_compression !== undefined && !tiff)
          ctx.addIssue({
            code: 'custom',
            path: ['tiff_compression'],
            message: 'Сжатие TIFF задаётся только для tiff/tif.',
          });
        if (args.transparent !== undefined && !tiff)
          ctx.addIssue({
            code: 'custom',
            path: ['transparent'],
            message: 'Прозрачность доступна только TIFF.',
          });
        if (args.color_mode !== undefined && !bitmap)
          ctx.addIssue({
            code: 'custom',
            path: ['color_mode'],
          message: 'Режим цвета доступен только JPG и TIFF.',
          });
        if (args.use_document_profile !== undefined && !bitmap)
          ctx.addIssue({
            code: 'custom',
            path: ['use_document_profile'],
          message: 'Профиль документа доступен только JPG и TIFF.',
          });
        if (args.text_mode !== undefined && !['ai', 'eps'].includes(args.format))
          ctx.addIssue({
            code: 'custom',
            path: ['text_mode'],
            message: 'Режим текста задаётся только для AI/EPS.',
          });
      }),
    readOnly: false,
    destructive: true,
    description: 'Экспорт PNG/PDF/SVG/JPEG/TIFF/AI/EPS/DXF/PLT через промежуточный файл с автоматической заменой назначения. Возвращает job_id.',
  },
  corel_preview: {
    schema: z.strictObject({
      ...document,
      page_index: pageIndex.optional(),
      target: z.enum(['page', 'selection']).optional(),
      range: z.enum(['page', 'selection']).optional(),
      frame_static_id: z.number().int().positive().max(2147483647).optional(),
      compare_job_id: z.string().uuid().optional(),
      max_size: z.number().int().min(64).max(2400).default(1200),
      ...deadline,
    })
      .superRefine((args, ctx) => {
        if (args.frame_static_id !== undefined && (!args.page_index || (args.target ?? args.range) === 'selection'))
          ctx.addIssue({ code: 'custom', path: ['frame_static_id'], message: 'Укажите страницу и StaticID рамки без выделения.' });
        if (args.target !== undefined && args.range !== undefined && args.target !== args.range)
          ctx.addIssue({ code: 'custom', path: ['target'], message: 'target и legacy range должны совпадать.' });
      })
      .transform((args) => ({ ...args, target: args.target ?? args.range ?? 'page' })),
    readOnly: true,
    description: 'PNG-превью страницы или выделения (`target=page|selection`). Для области по рамке укажите frame_static_id и page_index при target=page. Для сравнения укажите compare_job_id предыдущего превью и тот же max_size. Только по явной просьбе пользователя: не вызывать автоматически после рисования, проверки, сохранения или экспорта. Если предложить превью вопросом «Нужно превью?» как необязательное примечание, ожидание ответа не останавливает и не задерживает рисование; отсутствие ответа 10 секунд = отказ. Получить изображение через corel_get_job.',
  },
  corel_describe_api: {
    schema: z
      .strictObject({
        kind: z.enum(['types', 'members', 'enum']),
        name: z
          .string()
          .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Допустимо только имя типа или перечисления.')
          .max(200)
          .optional(),
        filter: z.string().max(200).default(''),
        offset,
        limit: z.number().int().min(1).max(200).default(100),
        ...deadline,
      })
      .refine((v) => v.kind === 'types' || !!v.name, {
        message: 'Для members/enum нужно имя.',
        path: ['name'],
      }),
    readOnly: true,
    description: 'Метаданные установленного API 27; выражения и вызовы запрещены. Возвращает job_id.',
  },
  corel_measure_shapes: {
    schema: z.strictObject({
      ...document,
      page_index: pageIndex.optional(),
      static_ids: shapeIds.optional(),
      tolerance_mm: z.number().min(0.001).max(1).default(0.01),
      ...deadline,
    }),
    readOnly: true,
    description:
      'Измерить векторные фигуры или выделение: минимальная ширина и прямоугольник по объектам и набору. Возвращает job_id.',
  },
  corel_add_note: {
    schema: z.strictObject({
      ...request,
      category: z.enum(['lesson', 'limitation', 'idea']),
      text: z.string().trim().min(1).max(4000),
      job_id: jobIdSchema.optional(),
    }),
    readOnly: false,
    local: true,
    description: 'Локально сохранить непроверенную находку. Текст не исполняется и не меняет скилл.',
  },
  corel_export_diagnostics: {
    schema: z.strictObject({
      ...request,
      job_id: jobIdSchema,
      path: absolutePath.optional(),
      overwrite: z.boolean().default(false),
    }),
    readOnly: false,
    destructive: true,
    local: true,
    description:
      'Создать локальный краткий технический отчёт без кода, путей и пользовательского содержимого.',
  },
  corel_list_artifacts: {
    schema: z.strictObject({ offset, limit: z.number().int().min(1).max(200).default(50) }),
    readOnly: true,
    local: true,
    description: 'Показать размеры, возраст и защищённые артефакты заданий.',
  },
  corel_prune_artifacts: {
    schema: z.strictObject({
      ...request,
      candidates: z
        .array(z.strictObject({ job_id: jobIdSchema, prune_token: z.string().regex(/^[a-f0-9]{64}$/) }))
        .min(1)
        .max(100)
        .refine(
          (items) => new Set(items.map((item) => item.job_id)).size === items.length,
          'Задания в списке очистки не должны повторяться.',
        ),
    }),
    readOnly: false,
    destructive: true,
    local: true,
    description:
      'Удалить выбранные внутренние артефакты после проверки prune_token; компактный отчёт и идемпотентность сохраняются.',
  },
  corel_acknowledge_outcome: {
    schema: z.strictObject({
      ...request,
      job_id: jobIdSchema,
      note: z
        .string()
        .trim()
        .min(3)
        .max(2000)
        .describe('Что именно проверено в документе/отчёте перед явным разбором небезопасного исхода.'),
    }),
    readOnly: false,
    destructive: true,
    local: true,
    description:
      'После проверки состояния документа явно разобрать unknown/частичный исход и снять запрет новых правок. Не меняет исход задания, не удаляет отчёты и не повторяет операцию.',
  },
};
export const getJobSchema = z.strictObject({
  job_id: z.string().min(1).max(100),
  wait_seconds: z.number().min(0).max(20).default(0),
  log_lines: z.number().int().min(0).max(200).default(50),
  include_preview: z.boolean().default(false),
});
export const guideSchema = z.strictObject({
  topic: z.enum(['skill', 'tools', 'operations', 'api', 'recipes', 'pitfalls', 'install']).optional(),
  offset,
  limit: z.number().int().min(1).max(20000).default(8000),
});
export const listArtifactsSchema = z.strictObject({
  offset,
  limit: z.number().int().min(1).max(200).default(50),
});
