/**
 * Упаковка элементов и вопросов в батчи и исполнение плана с пулом
 * параллельности (docs/architecture/providers-and-models.md §4,
 * docs/architecture/system.md §3).
 *
 * Правила, которые здесь зашиты:
 * - `guide` попадает в `state` один раз, а не в каждый вопрос матрицы;
 * - вопрос адресуется ключом `${item_id}__${question_id}`; небезопасный
 *   `item_id` заменяется внутренним `i0001` (обратная таблица — в `refs`);
 * - 2D-бюджет: элементов в батче не больше `maxQuestionsPerRequest / вопросов`,
 *   а `state` + медиа-токены + вопросы + overhead не выходят за 80% окна модели;
 * - элемент с медиа-частями всегда идёт отдельным батчем (1 медиа-элемент =
 *   1 батч на группу вопросов) и не смешивается с другими элементами;
 * - элемент, который не влезает один, помечается `skipped_too_large`;
 * - при safety-блокировке батч делится пополам до изоляции элемента; ошибка
 *   `bad_request` (в том числе переполнение окна) не делится и не ретраится.
 */
import type { ContentPart } from "./media.js";
import type { ResolvedModel } from "./registry.js";
import type { QuestionDef, Rubric } from "./schema.js";
import type { ModelAlias } from "./types.js";
import {
  ProviderError,
  primitiveTypeOf,
  type DecisionProvider,
  type NormalizedAnswer,
  type ProviderErrorKind,
  type ProviderUsage,
} from "./providers/types.js";
import {
  REQUEST_OVERHEAD_TOKENS,
  estimateMediaTokens,
  estimateTokens,
  safeRequestLimit,
} from "./tokenizer.js";

export const GUIDE_HEADER = "## Справочник правил оценки";
export const DATA_HEADER = "## Данные для оценки";

/** Безопасный `item_id`: буквы, цифры, `_`, `-`, длина 1..64. */
const SAFE_API_ITEM_ID = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Потолок «state + один вопрос» ниже общего окна. По документации он вдвое
 * ниже только у jev (32 000 при окне 64 000), у остальных моделей совпадает.
 */
const PER_QUESTION_WINDOW_CAPS: Partial<Record<ModelAlias, number>> = {
  jev: 32_000,
};

export interface BatcherItem {
  id: string;
  content: string;
  /** Медиа-части элемента (не-текст); движок передаёт пути/метаданные без base64. */
  media?: ContentPart[];
  /** Для canonical media.parts: точный порядок чередования text/media. */
  orderedParts?: ContentPart[];
}

export interface BatchLimits {
  contextWindow: number;
  maxQuestionsPerRequest: number;
  perQuestionWindow: number;
}

/** Лимиты модели для планировщика: окно реестра плюс потолок одного вопроса. */
export function batchLimitsFor(model: ResolvedModel): BatchLimits {
  return {
    contextWindow: model.contextWindow,
    maxQuestionsPerRequest: model.maxQuestionsPerRequest,
    perQuestionWindow:
      PER_QUESTION_WINDOW_CAPS[model.alias] ?? model.contextWindow,
  };
}

export interface PlannedItem extends BatcherItem {
  /** Идентификатор в `state` и ключах вопросов. */
  apiId: string;
}

export interface BatchQuestionRef {
  itemId: string;
  questionId: string;
}

export interface PlannedBatch {
  index: number;
  modelAlias: ModelAlias;
  items: PlannedItem[];
  questionIds: string[];
  state: string;
  /** Медиа-части батча (плоский список); отсутствуют у текстовых батчей. */
  media?: ContentPart[];
  /** Точный state для mixed orderedParts (чередование text/media без склейки). */
  stateParts?: ContentPart[];
  /** API-ключ → определение вопроса с якорем элемента. */
  questions: Record<string, QuestionDef>;
  /** API-ключ → исходные `item_id` и `question_id`. */
  refs: Record<string, BatchQuestionRef>;
  estimatedTokens: number;
}

export interface SkippedItem {
  itemId: string;
  /** Идентификатор элемента в `state`: дедуп идёт по нему, а не по `item_id`. */
  apiId: string;
  /** Группа вопросов, для которой элемент не поместился в окно. */
  questionIds: string[];
  reason: "skipped_too_large";
  estimatedTokens: number;
}

export interface BatchPlan {
  modelAlias: ModelAlias;
  /** Исходная рубрика: нужна для пересборки батча после деления. */
  rubric: Rubric;
  batches: PlannedBatch[];
  skipped: SkippedItem[];
  questionsPerItem: number;
  estimatedTokens: number;
}

export interface BatchPlanOptions {
  modelAlias: ModelAlias;
  limits: BatchLimits;
  rubric: Rubric;
  items: BatcherItem[];
}

/**
 * Назначает `apiId` каждому элементу: безопасный `item_id` используется как
 * есть, остальные (пути файлов, повторяющиеся id) получают `i0001`, `i0002`…
 */
export function assignApiItemIds(items: BatcherItem[]): string[] {
  const used = new Set<string>();
  const assigned: string[] = new Array(items.length);
  const generated: number[] = [];

  items.forEach((item, index) => {
    if (SAFE_API_ITEM_ID.test(item.id) && !used.has(item.id)) {
      used.add(item.id);
      assigned[index] = item.id;
    } else {
      generated.push(index);
    }
  });

  let counter = 1;
  for (const index of generated) {
    let candidate = `i${String(counter).padStart(4, "0")}`;
    while (used.has(candidate)) {
      counter += 1;
      candidate = `i${String(counter).padStart(4, "0")}`;
    }
    used.add(candidate);
    assigned[index] = candidate;
    counter += 1;
  }

  return assigned;
}

function buildState(guide: string | undefined, items: PlannedItem[]): string {
  const sections: string[] = [];
  if (guide !== undefined && guide.length > 0) {
    sections.push(`${GUIDE_HEADER}\n${guide}`);
  }
  const blocks = items.map(
    (item) => `[ITEM id="${item.apiId}"]\n${item.content}\n[/ITEM]`,
  );
  sections.push(`${DATA_HEADER}\n${blocks.join("\n")}`);
  return sections.join("\n\n");
}

function anchoredQuestion(
  apiId: string,
  question: QuestionDef,
): QuestionDef {
  const instructions = `Для элемента [${apiId}]: ${question.instructions}`;
  switch (question.type) {
    case "bool":
      return { ...question, instructions };
    case "choice":
      return { ...question, instructions };
    case "score":
      return { ...question, instructions };
    case "box":
      return { ...question, instructions };
  }
}

interface MeasuredBatch {
  state: string;
  stateParts?: ContentPart[];
  media: ContentPart[];
  questions: Record<string, QuestionDef>;
  refs: Record<string, BatchQuestionRef>;
  estimatedTokens: number;
  perQuestionTokens: number;
}

function hasMediaItem(item: BatcherItem): boolean {
  return (
    (item.media !== undefined && item.media.length > 0) ||
    (item.orderedParts?.some((part) => part.type !== "text") ?? false)
  );
}

function orderedPartsOfItems(
  items: PlannedItem[],
): ContentPart[] | undefined {
  if (items.length !== 1) return undefined;
  const ordered = items[0]?.orderedParts;
  if (ordered === undefined || ordered.length === 0) return undefined;
  return ordered;
}

function buildOrderedStateParts(
  guide: string | undefined,
  orderedParts: ContentPart[],
): ContentPart[] {
  const parts: ContentPart[] = [];
  let userParts = orderedParts;
  if (guide !== undefined && guide.length > 0) {
    const guideText = `${GUIDE_HEADER}\n${guide}`;
    if (userParts[0]?.type === "text") {
      userParts = [
        { type: "text", text: `${guideText}\n\n${userParts[0].text}` },
        ...userParts.slice(1),
      ];
    } else {
      parts.push({ type: "text", text: guideText });
    }
  }
  parts.push(...userParts);
  return parts;
}

function measureBatch(
  guide: string | undefined,
  items: PlannedItem[],
  questionIds: string[],
  rubric: Rubric,
): MeasuredBatch {
  const orderedParts = orderedPartsOfItems(items);
  let state: string;
  let stateParts: ContentPart[] | undefined;
  let media: ContentPart[];
  let stateTokens: number;
  if (orderedParts !== undefined) {
    stateParts = buildOrderedStateParts(guide, orderedParts);
    state = stateParts
      .filter((part): part is Extract<ContentPart, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("\n\n");
    media = stateParts.filter((part) => part.type !== "text");
    const textTokens = stateParts.reduce(
      (sum, part) =>
        sum + (part.type === "text" ? estimateTokens(part.text) : 0),
      0,
    );
    stateTokens = textTokens + estimateMediaTokens(media);
  } else {
    state = buildState(guide, items);
    media = items.flatMap((item) => item.media ?? []);
    // Медиа-токены входят в state-часть бюджета и считаются один раз для обоих
    // лимитов (общий запрос и «state + один вопрос»).
    stateTokens = estimateTokens(state) + estimateMediaTokens(media);
  }
  const questions: Record<string, QuestionDef> = {};
  const refs: Record<string, BatchQuestionRef> = {};

  for (const item of items) {
    for (const questionId of questionIds) {
      const question = rubric.questions[questionId];
      if (question === undefined) continue;
      const apiKey = `${item.apiId}__${questionId}`;
      questions[apiKey] = anchoredQuestion(item.apiId, question);
      refs[apiKey] = { itemId: item.id, questionId };
    }
  }

  const questionsTokens = estimateTokens(JSON.stringify(questions));
  let maxQuestionTokens = 0;
  for (const question of Object.values(questions)) {
    maxQuestionTokens = Math.max(
      maxQuestionTokens,
      estimateTokens(JSON.stringify(question)),
    );
  }

  return {
    state,
    ...(stateParts === undefined ? {} : { stateParts }),
    media,
    questions,
    refs,
    estimatedTokens:
      stateTokens + questionsTokens + REQUEST_OVERHEAD_TOKENS,
    perQuestionTokens:
      stateTokens + maxQuestionTokens + REQUEST_OVERHEAD_TOKENS,
  };
}

function questionChunks(
  questionIds: string[],
  maxQuestions: number,
): string[][] {
  const chunks: string[][] = [];
  for (let start = 0; start < questionIds.length; start += maxQuestions) {
    chunks.push(questionIds.slice(start, start + maxQuestions));
  }
  return chunks;
}

function toBatch(
  index: number,
  modelAlias: ModelAlias,
  items: PlannedItem[],
  questionIds: string[],
  measured: MeasuredBatch,
): PlannedBatch {
  const batch: PlannedBatch = {
    index,
    modelAlias,
    items,
    questionIds,
    state: measured.state,
    questions: measured.questions,
    refs: measured.refs,
    estimatedTokens: measured.estimatedTokens,
  };
  if (measured.media.length > 0) batch.media = measured.media;
  if (measured.stateParts !== undefined) batch.stateParts = measured.stateParts;
  return batch;
}

/** Строит план батчей без сетевых вызовов (он же основа `dry_run`). */
export function planBatches(options: BatchPlanOptions): BatchPlan {
  const { modelAlias, limits, rubric, items } = options;
  const questionIds = Object.keys(rubric.questions);
  const apiIds = assignApiItemIds(items);
  const plannedItems: PlannedItem[] = items.map((item, index) => ({
    ...item,
    apiId: apiIds[index] ?? item.id,
  }));

  const safeRequest = safeRequestLimit(limits.contextWindow);
  const safePerQuestion = safeRequestLimit(limits.perQuestionWindow);
  const maxQuestionsPerRequest = Math.max(1, limits.maxQuestionsPerRequest);
  const chunks = questionChunks(questionIds, maxQuestionsPerRequest);

  const batches: PlannedBatch[] = [];
  // Дедуп по apiId: два элемента с одинаковым исходным item_id не схлопываются,
  // а один и тот же apiId в разных чанках дополняет список вопросов.
  const skippedByApiId = new Map<string, SkippedItem>();

  for (const chunk of chunks) {
    const maxItemsByCount = Math.max(
      1,
      Math.floor(maxQuestionsPerRequest / Math.max(1, chunk.length)),
    );
    let current: PlannedItem[] = [];
    let measured: MeasuredBatch | null = null;

    for (const item of plannedItems) {
      const candidateItems = [...current, item];
      const candidate = measureBatch(rubric.guide, candidateItems, chunk, rubric);
      // Медиа-элемент никогда не смешивается с другими элементами: он всегда
      // уходит отдельным батчем (1 медиа-элемент = 1 батч на группу вопросов).
      const candidateHasMedia =
        hasMediaItem(item) || current.some(hasMediaItem);
      const fits =
        !candidateHasMedia &&
        candidateItems.length <= maxItemsByCount &&
        candidate.estimatedTokens <= safeRequest &&
        candidate.perQuestionTokens <= safePerQuestion;

      if (fits) {
        current = candidateItems;
        measured = candidate;
        continue;
      }

      if (current.length > 0 && measured !== null) {
        batches.push(
          toBatch(batches.length, modelAlias, current, chunk, measured),
        );
        current = [];
        measured = null;
      }

      const solo = measureBatch(rubric.guide, [item], chunk, rubric);
      const soloFits =
        solo.estimatedTokens <= safeRequest &&
        solo.perQuestionTokens <= safePerQuestion;
      if (soloFits) {
        current = [item];
        measured = solo;
      } else {
        const existing = skippedByApiId.get(item.apiId);
        if (existing === undefined) {
          skippedByApiId.set(item.apiId, {
            itemId: item.id,
            apiId: item.apiId,
            questionIds: [...chunk],
            reason: "skipped_too_large",
            estimatedTokens: solo.estimatedTokens,
          });
        } else {
          for (const questionId of chunk) {
            if (!existing.questionIds.includes(questionId)) {
              existing.questionIds.push(questionId);
            }
          }
          existing.estimatedTokens = Math.max(
            existing.estimatedTokens,
            solo.estimatedTokens,
          );
        }
      }
    }

    if (current.length > 0 && measured !== null) {
      batches.push(toBatch(batches.length, modelAlias, current, chunk, measured));
    }
  }

  return {
    modelAlias,
    rubric,
    batches,
    skipped: [...skippedByApiId.values()],
    questionsPerItem: questionIds.length,
    estimatedTokens: batches.reduce(
      (total, batch) => total + batch.estimatedTokens,
      0,
    ),
  };
}

// --- Исполнение плана ------------------------------------------------------

export interface BatchedAnswer {
  itemId: string;
  questionId: string;
  /** Ключ, под которым ответ пришёл в `answers` провайдера. */
  apiKey: string;
  answer: NormalizedAnswer;
}

export interface BatcherFailure {
  batchIndex: number;
  itemIds: string[];
  kind: ProviderErrorKind;
  status: number | null;
  /** `trace_id` шлюза из тела ошибки: нужен для аудита и обращения в поддержку. */
  traceId: string | null;
  message: string;
}

export interface BatcherRunResult {
  answers: BatchedAnswer[];
  /** Изолированные элементы со статусом `safety_blocked`. */
  blocked: BatchedAnswer[];
  failures: BatcherFailure[];
  /**
   * Число обращений к `decide`, включая деление при safety. Внутренние
   * ретраи провайдера (429/5xx) здесь не видны.
   */
  batchesTotal: number;
  usage: ProviderUsage;
  /**
   * Версия ответившей модели (`jev-1.14.0`, `…-20261111`). Батч может делиться
   * на несколько вызовов — берём первую непустую версию, она уходит в аудит.
   */
  responseModel: string | null;
  /** Суммарные/нормализованные метаданные ответов провайдера. */
  providerMeta?: Record<string, unknown>;
}

export interface RunPlanOptions {
  /**
   * Одновременных HTTP-вызовов. По умолчанию 1: движок передаёт
   * `DECIDE_MAX_CONCURRENCY` из конфига.
   */
  concurrency?: number;
}

type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

function createLimiter(max: number): Limiter {
  let active = 0;
  const waiting: Array<() => void> = [];

  return async function limit<T>(task: () => Promise<T>): Promise<T> {
    if (active >= max) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      const next = waiting.shift();
      if (next) next();
    }
  };
}

function accumulateUsage(target: ProviderUsage, usage: ProviderUsage): void {
  target.inputTokens += usage.inputTokens;
  target.outputTokens += usage.outputTokens;
  if (usage.costRub !== undefined) {
    target.costRub = (target.costRub ?? 0) + usage.costRub;
  }
  if (usage.costUsd !== undefined) {
    target.costUsd = (target.costUsd ?? 0) + usage.costUsd;
  }
}

function rebuildBatch(
  plan: BatchPlan,
  batch: PlannedBatch,
  items: PlannedItem[],
): PlannedBatch {
  const measured = measureBatch(
    plan.rubric.guide,
    items,
    batch.questionIds,
    plan.rubric,
  );
  const rebuilt: PlannedBatch = {
    ...batch,
    items,
    state: measured.state,
    questions: measured.questions,
    refs: measured.refs,
    estimatedTokens: measured.estimatedTokens,
  };
  if (measured.media.length > 0) {
    rebuilt.media = measured.media;
  } else {
    delete rebuilt.media;
  }
  if (measured.stateParts !== undefined) {
    rebuilt.stateParts = measured.stateParts;
  } else {
    delete rebuilt.stateParts;
  }
  return rebuilt;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Объединяет providerMeta нескольких ответов: provider/response_model не
 * теряются, input_tokens_by_modality суммируется по модальностям только если
 * адаптер реально его вернул (OpenRouter-разбивка не выдумывается).
 */
export function mergeProviderMetaInto(
  target: Record<string, unknown>,
  incoming: unknown,
  responseModel: string | null = null,
): void {
  if (isRecord(incoming)) {
    for (const [key, value] of Object.entries(incoming)) {
      if (key === "input_tokens_by_modality" && Array.isArray(value)) {
        const byModality = new Map<string, number>();
        const pushRows = (rows: unknown) => {
          if (!Array.isArray(rows)) return;
          for (const row of rows) {
            if (!isRecord(row)) continue;
            const modality = row["modality"];
            const tokens = row["tokens"];
            if (typeof modality !== "string" || typeof tokens !== "number") {
              continue;
            }
            byModality.set(modality, (byModality.get(modality) ?? 0) + tokens);
          }
        };
        pushRows(Array.isArray(target[key]) ? target[key] : []);
        pushRows(value);
        target[key] = [...byModality.entries()].map(([modality, tokens]) => ({
          modality,
          tokens,
        }));
        continue;
      }
      if (key === "response_model" && typeof value === "string") {
        const existing =
          typeof target[key] === "string"
            ? new Set(target[key].split(", ").filter((item) => item.length > 0))
            : new Set<string>();
        existing.add(value);
        target[key] = [...existing].join(", ");
        continue;
      }
      if (key === "cost_usd" && typeof value === "number") {
        const existing = target[key];
        target[key] = typeof existing === "number" ? existing + value : value;
        continue;
      }
      if (target[key] === undefined) target[key] = value;
    }
  }
  if (responseModel !== null && responseModel.length > 0) {
    const existing =
      typeof target["response_model"] === "string"
        ? new Set(
            target["response_model"].split(", ").filter((item) => item.length > 0),
          )
        : new Set<string>();
    existing.add(responseModel);
    target["response_model"] = [...existing].join(", ");
  }
}

interface RunContext {
  provider: DecisionProvider;
  limit: Limiter;
  answers: BatchedAnswer[];
  blocked: BatchedAnswer[];
  failures: BatcherFailure[];
  batchesTotal: number;
  usage: ProviderUsage;
  /**
   * Версия ответившей модели (`jev-1.14.0`, `…-20261111`). Батч может делиться
   * на несколько вызовов — берём первую непустую версию, она уходит в аудит.
   */
  responseModel: string | null;
  providerMeta: Record<string, unknown>;
}

async function runBatch(
  plan: BatchPlan,
  batch: PlannedBatch,
  context: RunContext,
): Promise<void> {
  context.batchesTotal += 1;
  try {
    const response = await context.limit(() =>
      context.provider.decide({
        modelAlias: batch.modelAlias,
        state:
          batch.stateParts ??
          [{ type: "text", text: batch.state }, ...(batch.media ?? [])],
        questions: batch.questions,
      }),
    );
    accumulateUsage(context.usage, response.usage);
    if (context.responseModel === null && response.responseModel !== null) {
      context.responseModel = response.responseModel;
    }
    mergeProviderMetaInto(
      context.providerMeta,
      response.providerMeta ?? response.usage.providerMeta,
      response.responseModel,
    );

    for (const [apiKey, answer] of Object.entries(response.answers)) {
      const ref = batch.refs[apiKey];
      if (ref === undefined) continue;
      context.answers.push({
        itemId: ref.itemId,
        questionId: ref.questionId,
        apiKey,
        answer,
      });
    }
    return;
  } catch (thrown) {
    const error =
      thrown instanceof ProviderError
        ? thrown
        : new ProviderError(
            "provider_error",
            thrown instanceof Error ? thrown.message : String(thrown),
            { status: null, retryable: false },
          );

    if (error.splittable && batch.items.length > 1) {
      const middle = Math.ceil(batch.items.length / 2);
      for (const half of [batch.items.slice(0, middle), batch.items.slice(middle)]) {
        await runBatch(plan, rebuildBatch(plan, batch, half), context);
      }
      return;
    }

    if (error.splittable) {
      for (const [apiKey, ref] of Object.entries(batch.refs)) {
        const question = batch.questions[apiKey];
        if (question === undefined) continue;
        context.blocked.push({
          itemId: ref.itemId,
          questionId: ref.questionId,
          apiKey,
          answer: {
            type: primitiveTypeOf(question),
            status: "safety_blocked",
            confidence: 0,
            confidenceSource: "none",
          },
        });
      }
      return;
    }

    context.failures.push({
      batchIndex: batch.index,
      itemIds: batch.items.map((item) => item.id),
      kind: error.kind,
      status: error.status,
      traceId: error.traceId,
      message: error.message,
    });
  }
}

function compareAnswers(left: BatchedAnswer, right: BatchedAnswer): number {
  if (left.itemId !== right.itemId) return left.itemId < right.itemId ? -1 : 1;
  if (left.questionId !== right.questionId) {
    return left.questionId < right.questionId ? -1 : 1;
  }
  return 0;
}

/**
 * Исполняет план: пул параллельности, деление батча при safety-блокировке,
 * изоляция `safety_blocked` и фиксация остальных ошибок без повторов.
 */
export async function runPlan(
  plan: BatchPlan,
  provider: DecisionProvider,
  options: RunPlanOptions = {},
): Promise<BatcherRunResult> {
  const context: RunContext = {
    provider,
    limit: createLimiter(Math.max(1, options.concurrency ?? 1)),
    answers: [],
    blocked: [],
    failures: [],
    batchesTotal: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
    responseModel: null,
    providerMeta: {},
  };

  await Promise.all(
    plan.batches.map((batch) => runBatch(plan, batch, context)),
  );

  context.answers.sort(compareAnswers);
  context.blocked.sort(compareAnswers);

  return {
    answers: context.answers,
    blocked: context.blocked,
    failures: context.failures,
    batchesTotal: context.batchesTotal,
    usage: context.usage,
    responseModel: context.responseModel,
    ...(Object.keys(context.providerMeta).length > 0
      ? { providerMeta: context.providerMeta }
      : {}),
  };
}
