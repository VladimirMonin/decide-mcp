/**
 * Входные контракты ядра: рубрика, источники, фильтры и перевод внутренних
 * примитивов в формат провайдера `POST /api/v1/systemone`.
 *
 * `zod` проверяет форму и типы полей, а правила домена (число опций `choice`,
 * ступеней `score`, запрет `box` в MVP) собраны в `lintRubric`, чтобы ошибки
 * блокировки и предупреждения линтера возвращались одним объектом
 * `RubricValidation`. Значения по умолчанию (`max_files: 500`,
 * `logic: "and"`, проекции) схемы не подставляют — их применяют потребители
 * (`sources.ts`, `query.ts`).
 *
 * Источник правды: docs/architecture/contracts.md §1–2; фактический формат
 * провайдера — docs/verification/step0-smoke-2026-11-22.md.
 */
import { z } from "zod";
import { MODEL_REGISTRY } from "./registry.js";
import type { ModelAlias } from "./types.js";

// --- Идентификаторы и лимиты контракта --------------------------------------

/** Разрешённые имена вопросов: буквы, цифры, `_`, `-`; длина 1..64. */
export const QUESTION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export const CHOICE_OPTIONS_MIN = 2;
export const CHOICE_OPTIONS_MAX = 255;
/** После ~50 вариантов калибровка `choice` заметно падает — предупреждение. */
export const CHOICE_OPTIONS_WARN_MAX = 50;

export const SCORE_LEVELS_MIN = 2;

// --- Ошибки и предупреждения ------------------------------------------------

export const RUBRIC_ERROR_CODES = ["invalid_rubric", "unsupported_in_mvp"] as const;
export type RubricErrorCode = (typeof RUBRIC_ERROR_CODES)[number];

export const RUBRIC_WARNING_CODES = [
  "choice_calibration_degradation",
  "score_levels_degradation",
  "choice_gemini_key_order",
] as const;
export type RubricWarningCode = (typeof RUBRIC_WARNING_CODES)[number];

/** Заглушка-плейсхолдер: только ключ `other` не всплывает в начало списка у gemini. */
const CHOICE_PLACEHOLDER_KEY = "other";
const CHOICE_PLACEHOLDER_ALIASES = ["none_of_the_above", "none"] as const;

/** Ошибка, блокирующая запуск; `path` указывает поле контракта. */
export interface RubricError {
  code: RubricErrorCode;
  path: string;
  message: string;
}

/** Предупреждение линтера: запуск не блокирует. */
export interface RubricWarning {
  code: RubricWarningCode;
  path: string;
  message: string;
}

export class SchemaError extends Error {
  override readonly name = "SchemaError";

  constructor(
    readonly code: RubricErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// --- Вопросы рубрики --------------------------------------------------------

export const questionIdSchema = z
  .string()
  .regex(
    QUESTION_ID_PATTERN,
    "question_id: допустимы только [a-zA-Z0-9_-], длина 1..64",
  );

export const boolQuestionSchema = z.strictObject({
  type: z.literal("bool"),
  instructions: z.string().trim().min(1),
  true_description: z.string().trim().min(1).optional(),
  false_description: z.string().trim().min(1).optional(),
});

export const choiceQuestionSchema = z.strictObject({
  type: z.literal("choice"),
  instructions: z.string().trim().min(1),
  /** Словарь { key: description }; количество проверяет `lintRubric`. */
  options: z.record(z.string().trim().min(1), z.string().trim().min(1)),
});

export const scoreQuestionSchema = z.strictObject({
  type: z.literal("score"),
  instructions: z.string().trim().min(1),
  /** Упорядоченные ступени от минимума (индекс 0) к максимуму. */
  levels: z.array(z.string().trim().min(1)),
});

/** Зарезервирован под мультимодальность; в текстовом MVP отклоняется линтером. */
export const boxQuestionSchema = z.strictObject({
  type: z.literal("box"),
  instructions: z.string().trim().min(1),
});

export const questionDefSchema = z.discriminatedUnion("type", [
  boolQuestionSchema,
  choiceQuestionSchema,
  scoreQuestionSchema,
  boxQuestionSchema,
]);

export type BoolQuestion = z.infer<typeof boolQuestionSchema>;
export type ChoiceQuestion = z.infer<typeof choiceQuestionSchema>;
export type ScoreQuestion = z.infer<typeof scoreQuestionSchema>;
export type BoxQuestion = z.infer<typeof boxQuestionSchema>;
export type QuestionDef = z.infer<typeof questionDefSchema>;

// --- Рубрика ----------------------------------------------------------------

export const rubricSchema = z.strictObject({
  name: z.string().trim().min(1).optional(),
  /** Общие правила: движок вставляет их один раз в шапку state. */
  guide: z.string().trim().min(1).optional(),
  questions: z.record(questionIdSchema, questionDefSchema),
});

export type Rubric = z.infer<typeof rubricSchema>;

export interface RubricValidationOptions {
  /** Модель прогона: от неё зависит жёсткий потолок ступеней `score`. */
  model?: ModelAlias;
}

export interface RubricValidation {
  /** `true` только когда нет ни одной блокирующей ошибки. */
  ok: boolean;
  /** Разобранная рубрика либо `null`, если структура не прошла `zod`. */
  rubric: Rubric | null;
  errors: RubricError[];
  warnings: RubricWarning[];
}

function issuePath(path: readonly PropertyKey[]): string {
  return path.length > 0 ? path.map(String).join(".") : "rubric";
}

function lintChoice(
  path: string,
  question: ChoiceQuestion,
): { errors: RubricError[]; warnings: RubricWarning[] } {
  const errors: RubricError[] = [];
  const warnings: RubricWarning[] = [];
  const keys = Object.keys(question.options);
  const count = keys.length;
  const optionsPath = `${path}.options`;

  if (count < CHOICE_OPTIONS_MIN) {
    errors.push({
      code: "invalid_rubric",
      path: optionsPath,
      message: `Опций ${count}: у choice минимум ${CHOICE_OPTIONS_MIN} варианта.`,
    });
  } else if (count > CHOICE_OPTIONS_MAX) {
    errors.push({
      code: "invalid_rubric",
      path: optionsPath,
      message: `Опций ${count}: у choice максимум ${CHOICE_OPTIONS_MAX}.`,
    });
  } else if (count > CHOICE_OPTIONS_WARN_MAX) {
    warnings.push({
      code: "choice_calibration_degradation",
      path: optionsPath,
      message: `Опций ${count}: после ~${CHOICE_OPTIONS_WARN_MAX} вариантов калибровка падает, сократите список.`,
    });
  }

  // gemini сортирует ключи по алфавиту: "none..." встанет первым и перетянет
  // вероятности, поэтому заглушку просят называть строго "other". Рубрика
  // переиспользуется между моделями, поэтому предупреждаем без привязки к модели.
  if (!keys.includes(CHOICE_PLACEHOLDER_KEY)) {
    const alias = CHOICE_PLACEHOLDER_ALIASES.find((key) => keys.includes(key));
    if (alias !== undefined) {
      warnings.push({
        code: "choice_gemini_key_order",
        path: optionsPath,
        message: `Ключ "${alias}" без ключа "${CHOICE_PLACEHOLDER_KEY}": gemini сортирует варианты по алфавиту, и заглушка встанет первой — назовите её "${CHOICE_PLACEHOLDER_KEY}".`,
      });
    }
  }

  return { errors, warnings };
}

function lintScore(
  path: string,
  question: ScoreQuestion,
  model: ModelAlias | undefined,
): { errors: RubricError[]; warnings: RubricWarning[] } {
  const errors: RubricError[] = [];
  const warnings: RubricWarning[] = [];
  const count = question.levels.length;
  const levelsPath = `${path}.levels`;
  // Потолки ступеней — из паспорта модели (docs/architecture/providers-and-models.md §3):
  // у gemini maxScoreLevels 255 при рекомендации 10, у ms/jev/luna оба значения 10.
  // Без явной модели действует паспорт jev (`DECIDE_DEFAULT_MODEL`).
  const passport =
    model === undefined ? MODEL_REGISTRY.jev : MODEL_REGISTRY[model];
  const hardCap = passport.maxScoreLevels;
  const recommendedMax = passport.recommendedScoreLevels;
  const capOwner =
    model === undefined ? "у модели по умолчанию jev" : `у модели ${model}`;

  if (count < SCORE_LEVELS_MIN) {
    errors.push({
      code: "invalid_rubric",
      path: levelsPath,
      message: `Ступеней ${count}: у score минимум ${SCORE_LEVELS_MIN}.`,
    });
  } else if (count > hardCap) {
    errors.push({
      code: "invalid_rubric",
      path: levelsPath,
      message: `Ступеней ${count}: ${capOwner} жёсткий потолок ${hardCap}.`,
    });
  } else if (count > recommendedMax) {
    warnings.push({
      code: "score_levels_degradation",
      path: levelsPath,
      message: `Ступеней ${count}: Google рекомендует держать score в диапазоне 2..${recommendedMax}.`,
    });
  }

  return { errors, warnings };
}

function lintRubric(
  rubric: Rubric,
  options: RubricValidationOptions,
): { errors: RubricError[]; warnings: RubricWarning[] } {
  const errors: RubricError[] = [];
  const warnings: RubricWarning[] = [];
  const entries = Object.entries(rubric.questions);

  if (entries.length === 0) {
    errors.push({
      code: "invalid_rubric",
      path: "questions",
      message: "Рубрика не содержит ни одного вопроса.",
    });
  }

  for (const [questionId, question] of entries) {
    const path = `questions.${questionId}`;
    switch (question.type) {
      case "box":
        errors.push({
          code: "unsupported_in_mvp",
          path,
          message:
            "Примитив box требует медиа и в текстовом MVP недоступен; используйте bool, choice или score.",
        });
        break;
      case "bool":
        break;
      case "choice": {
        const linted = lintChoice(path, question);
        errors.push(...linted.errors);
        warnings.push(...linted.warnings);
        break;
      }
      case "score": {
        const linted = lintScore(path, question, options.model);
        errors.push(...linted.errors);
        warnings.push(...linted.warnings);
        break;
      }
    }
  }

  return { errors, warnings };
}

/**
 * Проверяет рубрику целиком: структурные ошибки `zod`, затем правила домена.
 * Блокирующие ошибки — в `errors`, рекомендации — в `warnings`.
 */
export function validateRubric(
  input: unknown,
  options: RubricValidationOptions = {},
): RubricValidation {
  const parsed = rubricSchema.safeParse(input);
  if (!parsed.success) {
    const errors: RubricError[] = parsed.error.issues.map((issue) => ({
      code: "invalid_rubric",
      path: issuePath(issue.path),
      message: issue.message,
    }));
    return { ok: false, rubric: null, errors, warnings: [] };
  }

  const rubric = parsed.data;
  const { errors, warnings } = lintRubric(rubric, options);
  return { ok: errors.length === 0, rubric, errors, warnings };
}

// --- Безопасные фильтры -----------------------------------------------------

export const FILTER_FIELDS = ["prob", "score", "choice", "confidence"] as const;
export type FilterField = (typeof FILTER_FIELDS)[number];

export const FILTER_OPS = [">=", ">", "<=", "<", "=", "!=", "in"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

export const filterConditionSchema = z.strictObject({
  question_id: questionIdSchema,
  field: z.enum(FILTER_FIELDS),
  op: z.enum(FILTER_OPS),
  value: z.union([z.number(), z.string(), z.array(z.string()).min(1)]),
});

export type FilterCondition = z.infer<typeof filterConditionSchema>;

export const filterExprSchema = z.strictObject({
  logic: z.enum(["and", "or"]).optional(),
  conditions: z.array(filterConditionSchema),
});

export type FilterExpr = z.infer<typeof filterExprSchema>;

// --- Источники данных -------------------------------------------------------

export const SOURCE_TYPES = [
  "text",
  "file",
  "files",
  "glob",
  "jsonl",
  "from_run",
  "media",
] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

// --- Медиа-источник ---------------------------------------------------------

export const MEDIA_KINDS = ["image", "audio", "video", "pdf"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const MEDIA_RESOLUTIONS = ["low", "medium", "high", "ultra_high"] as const;
export type MediaResolution = (typeof MEDIA_RESOLUTIONS)[number];

export const VIDEO_LAYERS = ["frames", "audio"] as const;
export type VideoLayer = (typeof VIDEO_LAYERS)[number];

export const PDF_LAYERS = ["page_text", "page_image"] as const;
export type PdfLayer = (typeof PDF_LAYERS)[number];

/** Проекция длинных агентских сессий в `jsonl` и `from_run`. */
export const PROJECTIONS = ["raw", "skeleton", "full"] as const;
export type Projection = (typeof PROJECTIONS)[number];

/** Формат JSONL: автоопределение Pi v3 или принудительный выбор парсера. */
export const JSONL_FORMATS = ["auto", "generic", "pi_session_v3"] as const;
export type JsonlFormat = (typeof JSONL_FORMATS)[number];

export const textSourceSchema = z.strictObject({
  type: z.literal("text"),
  items: z
    .array(
      z.strictObject({
        id: z.string().trim().min(1),
        content: z.string(),
        meta: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .min(1),
});

export const fileSourceSchema = z.strictObject({
  type: z.literal("file"),
  path: z.string().trim().min(1),
  mode: z.enum(["whole", "lines"]).optional(),
  max_lines: z.number().int().positive().optional(),
});

export const filesSourceSchema = z.strictObject({
  type: z.literal("files"),
  paths: z.array(z.string().trim().min(1)).min(1),
});

export const globSourceSchema = z.strictObject({
  type: z.literal("glob"),
  pattern: z.string().trim().min(1),
  ignore: z.array(z.string().trim().min(1)).optional(),
  /** Включать пути из BASE_IGNORE (.git, node_modules, dist, build, .venv, *.lock). */
  include_default_ignored: z.boolean().optional(),
  max_files: z.number().int().positive().optional(),
});

export const jsonlSourceSchema = z.strictObject({
  type: z.literal("jsonl"),
  path: z.string().trim().min(1),
  id_field: z.string().trim().min(1).optional(),
  /** `auto` (по умолчанию) определяет Pi v3 по структуре строк. */
  jsonl_format: z.enum(JSONL_FORMATS).optional(),
  projection: z.enum(PROJECTIONS).optional(),
  prefilter_tags: z.boolean().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
});

export const fromRunSourceSchema = z.strictObject({
  type: z.literal("from_run"),
  run_id: z.string().trim().min(1),
  /** Необязателен: без фильтра берутся все элементы прогона. */
  where: filterExprSchema.optional(),
  context_window: z.number().int().nonnegative().optional(),
  projection: z.enum(PROJECTIONS).optional(),
  limit: z.number().int().positive().optional(),
});

export const pdfPagesSchema = z
  .strictObject({
    start: z.number().int().min(1).optional(),
    end: z.number().int().min(1).optional(),
  })
  .superRefine((pages, ctx) => {
    if (
      pages.start !== undefined &&
      pages.end !== undefined &&
      pages.start > pages.end
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["start"],
        message: "pages.start не может быть больше pages.end",
      });
    }
  });

export type MediaPages = z.infer<typeof pdfPagesSchema>;

export const MEDIA_OFFSET_PATTERN = /^\d+(?:\.\d+)?s$/;

function offsetToSeconds(value: string): number {
  return Number.parseFloat(value.slice(0, -1));
}

export interface MediaPageOptions {
  content_layers?: PdfLayer[];
  start_page?: number;
  end_page?: number;
}

export const mediaPageOptionsSchema = z
  .strictObject({
    content_layers: z.array(z.enum(PDF_LAYERS)).min(1).optional(),
    start_page: z.number().int().min(1).optional(),
    end_page: z.number().int().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.start_page !== undefined &&
      value.end_page !== undefined &&
      value.start_page > value.end_page
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["start_page"],
        message: "page_options.start_page не может быть больше end_page",
      });
    }
  });

export interface MediaOptionCheckInput {
  resolution?: MediaResolution;
  fps?: number;
  layers?: VideoLayer[] | PdfLayer[];
  content_layers?: VideoLayer[] | PdfLayer[];
  pages?: { start?: number; end?: number };
  page_options?: MediaPageOptions;
  start_offset?: string;
  end_offset?: string;
  sample_rate?: number;
  channels?: number;
}

export interface MediaOptionIssue {
  field: string;
  message: string;
}

function validateLayerField(
  kind: MediaKind,
  field: "layers" | "content_layers",
  layers: Array<string> | undefined,
  issues: MediaOptionIssue[],
): void {
  if (layers === undefined) return;
  if (kind === "video") {
    const valid =
      layers.length > 0 &&
      layers.every((layer) => layer === "frames" || layer === "audio");
    if (!valid) {
      issues.push({
        field,
        message: `Для video ${field}: только frames и/или audio`,
      });
    }
  } else if (kind === "pdf") {
    const valid =
      layers.length > 0 &&
      layers.every(
        (layer) => layer === "page_text" || layer === "page_image",
      );
    if (!valid) {
      issues.push({
        field,
        message: `Для pdf ${field}: только page_text и/или page_image`,
      });
    }
  } else {
    issues.push({
      field,
      message: `${field} допустим только для video или pdf`,
    });
  }
}

/** Правила домена для настроек медиа по фактическому виду файла. */
export function mediaOptionIssues(
  kind: MediaKind,
  options: MediaOptionCheckInput,
): MediaOptionIssue[] {
  const issues: MediaOptionIssue[] = [];

  if (options.resolution !== undefined) {
    if (kind === "audio") {
      issues.push({
        field: "resolution",
        message: "resolution не применяется к audio",
      });
    }
  }

  if (options.fps !== undefined) {
    if (kind !== "video") {
      issues.push({ field: "fps", message: "fps допустим только для video" });
    } else if (
      !Number.isFinite(options.fps) ||
      options.fps <= 0 ||
      options.fps > 24
    ) {
      issues.push({ field: "fps", message: "fps должен быть в диапазоне (0, 24]" });
    }
  }

  validateLayerField(kind, "layers", options.layers as string[] | undefined, issues);
  validateLayerField(
    kind,
    "content_layers",
    options.content_layers as string[] | undefined,
    issues,
  );

  if (options.pages !== undefined) {
    if (kind !== "pdf") {
      issues.push({ field: "pages", message: "pages допустим только для pdf" });
    } else {
      const start = options.pages.start;
      const end = options.pages.end;
      if (start !== undefined && (!Number.isInteger(start) || start < 1)) {
        issues.push({
          field: "pages.start",
          message: "pages.start должен быть целым >= 1",
        });
      }
      if (end !== undefined && (!Number.isInteger(end) || end < 1)) {
        issues.push({
          field: "pages.end",
          message: "pages.end должен быть целым >= 1",
        });
      }
      if (start !== undefined && end !== undefined && start > end) {
        issues.push({
          field: "pages",
          message: "pages.start не может быть больше pages.end",
        });
      }
    }
  }

  if (options.page_options !== undefined) {
    if (kind !== "pdf") {
      issues.push({
        field: "page_options",
        message: "page_options допустим только для pdf",
      });
    } else {
      validateLayerField(
        "pdf",
        "content_layers",
        options.page_options.content_layers,
        issues,
      );
      if (
        options.page_options.start_page !== undefined &&
        options.page_options.end_page !== undefined &&
        options.page_options.start_page > options.page_options.end_page
      ) {
        issues.push({
          field: "page_options",
          message: "page_options.start_page не может быть больше end_page",
        });
      }
    }
  }

  const offsetFields: Array<["start_offset" | "end_offset", string | undefined]> = [
    ["start_offset", options.start_offset],
    ["end_offset", options.end_offset],
  ];
  for (const [field, value] of offsetFields) {
    if (value === undefined) continue;
    if (kind !== "video") {
      issues.push({
        field,
        message: `${field} допустим только для video`,
      });
    } else if (!MEDIA_OFFSET_PATTERN.test(value)) {
      issues.push({
        field,
        message: `${field} должен быть строкой секунд вида "0s" или "10.5s"`,
      });
    }
  }
  if (
    kind === "video" &&
    options.start_offset !== undefined &&
    options.end_offset !== undefined &&
    MEDIA_OFFSET_PATTERN.test(options.start_offset) &&
    MEDIA_OFFSET_PATTERN.test(options.end_offset) &&
    offsetToSeconds(options.end_offset) <= offsetToSeconds(options.start_offset)
  ) {
    issues.push({
      field: "end_offset",
      message: "end_offset должен быть больше start_offset",
    });
  }

  if (options.sample_rate !== undefined) {
    if (kind !== "audio") {
      issues.push({
        field: "sample_rate",
        message: "sample_rate допустим только для audio",
      });
    } else if (!Number.isInteger(options.sample_rate) || options.sample_rate <= 0) {
      issues.push({
        field: "sample_rate",
        message: "sample_rate должен быть целым положительным числом",
      });
    }
  }
  if (options.channels !== undefined) {
    if (kind !== "audio") {
      issues.push({
        field: "channels",
        message: "channels допустим только для audio",
      });
    } else if (!Number.isInteger(options.channels) || options.channels <= 0) {
      issues.push({
        field: "channels",
        message: "channels должен быть целым положительным числом",
      });
    }
  }

  return issues;
}

const videoLayersListSchema = z.array(z.enum(VIDEO_LAYERS)).min(1);
const pdfLayersListSchema = z.array(z.enum(PDF_LAYERS)).min(1);
const layersUnionSchema = z.union([videoLayersListSchema, pdfLayersListSchema]);

function refineMediaLocation(
  value: { path?: string; url?: string },
  ctx: z.RefinementCtx,
): void {
  const hasPath = value.path !== undefined;
  const hasUrl = value.url !== undefined;
  if (hasPath === hasUrl) {
    ctx.addIssue({
      code: "custom",
      path: [],
      message: "укажите ровно одно из полей path или url",
    });
  }
}

export const mediaTextPartSchema = z
  .strictObject({
    type: z.literal("text"),
    text: z.string().min(1).optional(),
    path: z.string().trim().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    const hasText = value.text !== undefined;
    const hasPath = value.path !== undefined;
    if (hasText === hasPath) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "text-часть требует ровно одно из полей text или path",
      });
    }
  });

export const mediaImagePartSchema = z
  .strictObject({
    type: z.literal("image"),
    path: z.string().trim().min(1).optional(),
    url: z.string().trim().min(1).optional(),
    resolution: z.enum(MEDIA_RESOLUTIONS).optional(),
  })
  .superRefine((value, ctx) => {
    refineMediaLocation(value, ctx);
  });

export const mediaAudioPartSchema = z
  .strictObject({
    type: z.literal("audio"),
    path: z.string().trim().min(1).optional(),
    url: z.string().trim().min(1).optional(),
    sample_rate: z.number().int().positive().optional(),
    channels: z.number().int().positive().optional(),
  })
  .superRefine((value, ctx) => {
    refineMediaLocation(value, ctx);
    for (const issue of mediaOptionIssues("audio", value)) {
      ctx.addIssue({ code: "custom", path: [issue.field], message: issue.message });
    }
  });

export const mediaVideoPartSchema = z
  .strictObject({
    type: z.literal("video"),
    path: z.string().trim().min(1).optional(),
    url: z.string().trim().min(1).optional(),
    resolution: z.enum(MEDIA_RESOLUTIONS).optional(),
    fps: z.number().finite().gt(0).lte(24).optional(),
    content_layers: videoLayersListSchema.optional(),
    layers: videoLayersListSchema.optional(),
    start_offset: z.string().trim().regex(MEDIA_OFFSET_PATTERN).optional(),
    end_offset: z.string().trim().regex(MEDIA_OFFSET_PATTERN).optional(),
  })
  .superRefine((value, ctx) => {
    refineMediaLocation(value, ctx);
    for (const issue of mediaOptionIssues("video", value)) {
      ctx.addIssue({ code: "custom", path: [issue.field], message: issue.message });
    }
  });

export const mediaPdfPartSchema = z
  .strictObject({
    type: z.literal("pdf"),
    path: z.string().trim().min(1).optional(),
    url: z.string().trim().min(1).optional(),
    resolution: z.enum(MEDIA_RESOLUTIONS).optional(),
    content_layers: pdfLayersListSchema.optional(),
    layers: pdfLayersListSchema.optional(),
    page_options: mediaPageOptionsSchema.optional(),
    pages: pdfPagesSchema.optional(),
  })
  .superRefine((value, ctx) => {
    refineMediaLocation(value, ctx);
    for (const issue of mediaOptionIssues("pdf", value)) {
      ctx.addIssue({ code: "custom", path: [issue.field], message: issue.message });
    }
  });

function normalizeMediaPartInput(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return value;
  }
  const record = value as Record<string, unknown>;
  if (
    (record["type"] === "media" || record["type"] === undefined) &&
    typeof record["kind"] === "string"
  ) {
    const { type: _type, kind, ...rest } = record;
    return { ...rest, type: kind };
  }
  return value;
}

export const mediaPartInputSchema = z.preprocess(
  normalizeMediaPartInput,
  z.discriminatedUnion("type", [
    mediaTextPartSchema,
    mediaImagePartSchema,
    mediaAudioPartSchema,
    mediaVideoPartSchema,
    mediaPdfPartSchema,
  ]),
);

export type MediaInputPart = z.infer<typeof mediaPartInputSchema>;

export const mediaSourceSchema = z
  .strictObject({
    type: z.literal("media"),
    path: z.string().trim().min(1).optional(),
    paths: z.array(z.string().trim().min(1)).min(1).optional(),
    url: z.string().trim().min(1).optional(),
    urls: z.array(z.string().trim().min(1)).min(1).optional(),
    parts: z.array(mediaPartInputSchema).min(1).optional(),
    kind: z.enum(MEDIA_KINDS).optional(),
    resolution: z.enum(MEDIA_RESOLUTIONS).optional(),
    fps: z.number().finite().gt(0).lte(24).optional(),
    layers: layersUnionSchema.optional(),
    content_layers: layersUnionSchema.optional(),
    pages: pdfPagesSchema.optional(),
    page_options: mediaPageOptionsSchema.optional(),
    start_offset: z.string().trim().regex(MEDIA_OFFSET_PATTERN).optional(),
    end_offset: z.string().trim().regex(MEDIA_OFFSET_PATTERN).optional(),
    sample_rate: z.number().int().positive().optional(),
    channels: z.number().int().positive().optional(),
  })
  .superRefine((value, ctx) => {
    const hasPath = value.path !== undefined;
    const hasPaths = value.paths !== undefined;
    const hasUrl = value.url !== undefined;
    const hasUrls = value.urls !== undefined;
    const hasParts = value.parts !== undefined;
    const modes = [hasPath, hasPaths, hasUrl, hasUrls, hasParts].filter(Boolean).length;
    if (modes !== 1) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "media: укажите ровно одно из полей path, paths, url, urls или parts",
      });
    }
    if (value.paths !== undefined && value.paths.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["paths"],
        message: "media: paths не может быть пустым",
      });
    }
    if (value.urls !== undefined && value.urls.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["urls"],
        message: "media: urls не может быть пустым",
      });
    }
    if (hasParts) {
      const sharedFields = [
        "kind",
        "resolution",
        "fps",
        "layers",
        "content_layers",
        "pages",
        "page_options",
        "start_offset",
        "end_offset",
        "sample_rate",
        "channels",
      ].filter((field) => (value as Record<string, unknown>)[field] !== undefined);
      if (sharedFields.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["parts"],
          message:
            "media: при parts настройки задаются на каждой части, а не на верхнем уровне",
        });
      }
    }
    if (value.kind !== undefined && !hasParts) {
      for (const issue of mediaOptionIssues(value.kind, value)) {
        ctx.addIssue({
          code: "custom",
          path: [issue.field],
          message: issue.message,
        });
      }
    }
  });

export type TextSource = z.infer<typeof textSourceSchema>;
export type FileSource = z.infer<typeof fileSourceSchema>;
export type FilesSource = z.infer<typeof filesSourceSchema>;
export type GlobSource = z.infer<typeof globSourceSchema>;
export type JsonlSource = z.infer<typeof jsonlSourceSchema>;
export type FromRunSource = z.infer<typeof fromRunSourceSchema>;
export type MediaSource = z.infer<typeof mediaSourceSchema>;

export const sourceSchema = z.discriminatedUnion("type", [
  textSourceSchema,
  fileSourceSchema,
  filesSourceSchema,
  globSourceSchema,
  jsonlSourceSchema,
  fromRunSourceSchema,
  mediaSourceSchema,
]);

export type Source = z.infer<typeof sourceSchema>;

// --- Формат провайдера `/api/v1/systemone` ----------------------------------

export const PROVIDER_QUESTION_TYPES = ["noul", "choice", "score"] as const;
export type ProviderQuestionType = (typeof PROVIDER_QUESTION_TYPES)[number];

export interface ProviderNoulQuestion {
  type: "noul";
  instructions: string;
  true_description?: string;
  false_description?: string;
}

export interface ProviderChoiceQuestion {
  type: "choice";
  instructions: string;
  /** Словарь { key: description } — провайдер ждёт `criteria`, а не `options`. */
  criteria: Record<string, string>;
}

export interface ProviderScoreQuestion {
  type: "score";
  instructions: string;
  /** Упорядоченный массив ступеней — провайдер ждёт `criteria`, а не `levels`. */
  criteria: string[];
}

export type ProviderQuestion =
  | ProviderNoulQuestion
  | ProviderChoiceQuestion
  | ProviderScoreQuestion;

/**
 * Переводит внутренний примитив в тело вопроса провайдера.
 * Проверено 2026-11-22: запрос с `options`/`levels` получил
 * `HTTP 400 BAD_REQUEST` по пути `questions.<id>.criteria`.
 */
export function toProviderQuestion(question: QuestionDef): ProviderQuestion {
  switch (question.type) {
    case "bool": {
      const mapped: ProviderNoulQuestion = {
        type: "noul",
        instructions: question.instructions,
      };
      if (question.true_description !== undefined) {
        mapped.true_description = question.true_description;
      }
      if (question.false_description !== undefined) {
        mapped.false_description = question.false_description;
      }
      return mapped;
    }
    case "choice":
      return {
        type: "choice",
        instructions: question.instructions,
        criteria: { ...question.options },
      };
    case "score":
      return {
        type: "score",
        instructions: question.instructions,
        criteria: [...question.levels],
      };
    case "box":
      throw new SchemaError(
        "unsupported_in_mvp",
        "Примитив box недоступен в текстовом MVP; используйте bool, choice или score.",
      );
  }
}

/** Переводит все вопросы рубрики в словарь `questions` для провайдера. */
export function toProviderQuestions(
  rubric: Rubric,
): Record<string, ProviderQuestion> {
  const mapped: Record<string, ProviderQuestion> = {};
  for (const [questionId, question] of Object.entries(rubric.questions)) {
    mapped[questionId] = toProviderQuestion(question);
  }
  return mapped;
}
