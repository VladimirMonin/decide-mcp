import assert from "node:assert/strict";
import test from "node:test";
import type { QuestionDef } from "./schema.js";
import {
  ProviderError,
  type CatalogModelInfo,
  type DecisionProvider,
  type NormalizedAnswer,
  type ProviderBatchRequest,
  type ProviderBatchResponse,
} from "./providers/types.js";
import {
  batchLimitsFor,
  planBatches,
  runPlan,
  type BatchLimits,
  type BatchPlan,
  type BatcherItem,
} from "./batcher.js";
import { getModel } from "./registry.js";
import { joinTextParts, type ContentPart } from "./media.js";

const ONE_BOOL: Record<string, QuestionDef> = {
  is_code: { type: "bool", instructions: "Это код?" },
};

function limits(overrides: Partial<BatchLimits> = {}): BatchLimits {
  return {
    contextWindow: 100_000,
    maxQuestionsPerRequest: 100,
    perQuestionWindow: 100_000,
    ...overrides,
  };
}

function items(count: number, content = "фрагмент"): BatcherItem[] {
  return Array.from({ length: count }, (_unused, index) => ({
    id: `step_${String(index + 1).padStart(3, "0")}`,
    content,
  }));
}

function noulAnswer(prob = 0.9): NormalizedAnswer {
  return {
    type: "bool",
    status: "ok",
    prob,
    confidence: Math.max(prob, 1 - prob),
    confidenceSource: "max_prob",
  };
}

function okResponse(
  request: ProviderBatchRequest,
  make: (key: string) => NormalizedAnswer = () => noulAnswer(),
): ProviderBatchResponse {
  const answers: Record<string, NormalizedAnswer> = {};
  for (const key of Object.keys(request.questions)) answers[key] = make(key);
  return {
    answers,
    rawAnswers: {},
    usage: { inputTokens: 10, outputTokens: 1, costRub: 0.001 },
    latencyMs: 1,
    responseModel: "test-model",
  };
}

class StubProvider implements DecisionProvider {
  readonly name = "polza";
  readonly calls: ProviderBatchRequest[] = [];
  active = 0;
  maxActive = 0;

  constructor(
    private readonly handler: (
      request: ProviderBatchRequest,
    ) => Promise<ProviderBatchResponse>,
  ) {}

  async decide(request: ProviderBatchRequest): Promise<ProviderBatchResponse> {
    this.calls.push(request);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      return await this.handler(request);
    } finally {
      this.active -= 1;
    }
  }

  async fetchCatalog(): Promise<CatalogModelInfo[]> {
    return [];
  }
}

test("выносит guide в state один раз и ставит якоря элементов", () => {
  const plan = planBatches({
    modelAlias: "ms",
    limits: limits(),
    rubric: {
      guide: "Оценивай фрагменты кода.",
      questions: ONE_BOOL,
    },
    items: items(2),
  });

  assert.equal(plan.batches.length, 1);
  const batch = plan.batches[0];
  assert.ok(batch);
  assert.equal(batch.state.split("## Справочник правил оценки").length - 1, 1);
  assert.ok(batch.state.includes('[ITEM id="step_001"]'));
  assert.ok(batch.state.includes('[ITEM id="step_002"]'));
  assert.deepEqual(Object.keys(batch.questions), [
    "step_001__is_code",
    "step_002__is_code",
  ]);
  assert.equal(
    batch.questions["step_001__is_code"]?.instructions,
    "Для элемента [step_001]: Это код?",
  );
  assert.deepEqual(batch.refs["step_002__is_code"], {
    itemId: "step_002",
    questionId: "is_code",
  });
});

test("ограничивает число элементов двумя вопросами и лимитом модели", () => {
  const plan = planBatches({
    modelAlias: "ms",
    limits: limits({ maxQuestionsPerRequest: 4 }),
    rubric: {
      questions: {
        is_code: { type: "bool", instructions: "Это код?" },
        quality: { type: "score", instructions: "Насколько понятно?", levels: ["плохо", "хорошо"] },
      },
    },
    items: items(5),
  });

  assert.deepEqual(
    plan.batches.map((batch) => batch.items.length),
    [2, 2, 1],
  );
  assert.equal(plan.questionsPerItem, 2);
  assert.equal(plan.skipped.length, 0);
});

test("дробит один элемент по группам вопросов", () => {
  const plan = planBatches({
    modelAlias: "ms",
    limits: limits({ maxQuestionsPerRequest: 2 }),
    rubric: {
      questions: {
        q1: { type: "bool", instructions: "Первый?" },
        q2: { type: "bool", instructions: "Второй?" },
        q3: { type: "bool", instructions: "Третий?" },
        q4: { type: "bool", instructions: "Четвёртый?" },
        q5: { type: "bool", instructions: "Пятый?" },
      },
    },
    items: items(1),
  });

  assert.deepEqual(
    plan.batches.map((batch) => Object.keys(batch.questions).length),
    [2, 2, 1],
  );
  assert.equal(plan.questionsPerItem, 5);
  for (const batch of plan.batches) {
    assert.equal(batch.items.length, 1);
  }
});

test("пропускает элемент, который не влезает в окно один", () => {
  const plan = planBatches({
    modelAlias: "ms",
    limits: limits({ contextWindow: 1_200, perQuestionWindow: 1_200 }),
    rubric: { questions: ONE_BOOL },
    items: [
      { id: "small", content: "x" },
      { id: "huge", content: "ж".repeat(5_000) },
    ],
  });

  assert.equal(plan.skipped.length, 1);
  assert.equal(plan.skipped[0]?.itemId, "huge");
  assert.equal(plan.skipped[0]?.apiId, "huge");
  assert.deepEqual(plan.skipped[0]?.questionIds, ["is_code"]);
  assert.equal(plan.skipped[0]?.reason, "skipped_too_large");
  assert.ok((plan.skipped[0]?.estimatedTokens ?? 0) > 960);
  assert.deepEqual(
    plan.batches.flatMap((batch) => batch.items.map((item) => item.id)),
    ["small"],
  );
});

test("замечает небезопасный item_id и заменяет его внутренним", () => {
  const plan = planBatches({
    modelAlias: "ms",
    limits: limits(),
    rubric: { questions: ONE_BOOL },
    items: [{ id: "logs/session 01.jsonl", content: "текст" }],
  });

  const batch = plan.batches[0];
  assert.ok(batch);
  assert.equal(batch.items[0]?.apiId, "i0001");
  assert.deepEqual(Object.keys(batch.questions), ["i0001__is_code"]);
  assert.ok(batch.state.includes('[ITEM id="i0001"]'));
  assert.deepEqual(batch.refs["i0001__is_code"], {
    itemId: "logs/session 01.jsonl",
    questionId: "is_code",
  });
});

test("не схлопывает в skipped два элемента с одинаковым item_id", () => {
  const plan = planBatches({
    modelAlias: "ms",
    limits: limits({ contextWindow: 1_200, perQuestionWindow: 1_200 }),
    rubric: { questions: ONE_BOOL },
    items: [
      { id: "same", content: "ж".repeat(5_000) },
      { id: "same", content: "ж".repeat(5_000) },
    ],
  });

  assert.deepEqual(
    plan.skipped.map((entry) => entry.apiId),
    ["same", "i0001"],
  );
  assert.deepEqual(
    plan.skipped.map((entry) => entry.itemId),
    ["same", "same"],
  );
  for (const entry of plan.skipped) {
    assert.deepEqual(entry.questionIds, ["is_code"]);
  }
});

test("разводит повторяющиеся item_id по внутренним идентификаторам", () => {
  const plan = planBatches({
    modelAlias: "ms",
    limits: limits(),
    rubric: { questions: ONE_BOOL },
    items: [
      { id: "same", content: "первый" },
      { id: "same", content: "второй" },
      { id: "i0001", content: "третий" },
    ],
  });

  // "i0001" занят явным item_id, поэтому дубликат уходит на i0002.
  assert.deepEqual(
    plan.batches[0]?.items.map((item) => item.apiId),
    ["same", "i0002", "i0001"],
  );
});

test("исполняет план, складывает usage и отдаёт ответы по item_id", async () => {
  const plan = planBatches({
    modelAlias: "ms",
    limits: limits({ maxQuestionsPerRequest: 1 }),
    rubric: { questions: ONE_BOOL },
    items: items(2),
  });
  const provider = new StubProvider(async (request) => okResponse(request));

  const result = await runPlan(plan, provider);

  assert.equal(result.answers.length, 2);
  assert.equal(result.answers[0]?.itemId, "step_001");
  assert.equal(result.answers[0]?.answer.status, "ok");
  assert.equal(result.batchesTotal, 2);
  assert.equal(result.usage.inputTokens, 20);
  assert.equal(result.usage.outputTokens, 2);
  assert.equal(result.usage.costRub, 0.002);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.blocked, []);
});

test("делит батч пополам при safety и изолирует проблемный элемент", async () => {
  const plan = planBatches({
    modelAlias: "ms",
    limits: limits({ maxQuestionsPerRequest: 10 }),
    rubric: { questions: ONE_BOOL },
    items: [
      { id: "step_001", content: "обычный текст" },
      { id: "step_002", content: "ТОКСИЧНЫЙ фрагмент" },
      { id: "step_003", content: "обычный текст" },
      { id: "step_004", content: "обычный текст" },
    ],
  });
  const provider = new StubProvider(async (request) => {
    if (joinTextParts(request.state).includes("ТОКСИЧНЫЙ")) {
      throw new ProviderError("safety_blocked", "content_blocked", {
        status: 400,
        retryable: false,
      });
    }
    return okResponse(request);
  });

  const result = await runPlan(plan, provider);

  assert.equal(result.blocked.length, 1);
  assert.equal(result.blocked[0]?.itemId, "step_002");
  assert.equal(result.blocked[0]?.answer.status, "safety_blocked");
  assert.equal(result.blocked[0]?.answer.type, "bool");
  assert.deepEqual(
    result.answers.map((entry) => entry.itemId),
    ["step_001", "step_003", "step_004"],
  );
  assert.deepEqual(result.failures, []);
  // 1 батч + 2 половины + изоляция step_002 + успешная половина = 5 вызовов.
  assert.equal(result.batchesTotal, 5);
});

test("не делит батч при bad_request и фиксирует ошибку целиком", async () => {
  const plan = planBatches({
    modelAlias: "ms",
    limits: limits({ maxQuestionsPerRequest: 10 }),
    rubric: { questions: ONE_BOOL },
    items: items(3),
  });
  const provider = new StubProvider(async () => {
    throw new ProviderError("bad_request", "BAD_REQUEST: переполнение", {
      status: 400,
      retryable: false,
      traceId: "trace-batch-1",
    });
  });

  const result = await runPlan(plan, provider);

  assert.equal(result.batchesTotal, 1);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]?.kind, "bad_request");
  assert.equal(result.failures[0]?.traceId, "trace-batch-1");
  assert.deepEqual(result.failures[0]?.itemIds, [
    "step_001",
    "step_002",
    "step_003",
  ]);
  assert.deepEqual(result.answers, []);
  assert.deepEqual(result.blocked, []);
});

test("держит потолок параллельности", async () => {
  const plan = planBatches({
    modelAlias: "ms",
    limits: limits({ maxQuestionsPerRequest: 1 }),
    rubric: { questions: ONE_BOOL },
    items: items(4),
  });
  const provider = new StubProvider(async (request) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return okResponse(request);
  });

  const result = await runPlan(plan, provider, { concurrency: 2 });

  assert.equal(result.answers.length, 4);
  assert.equal(provider.maxActive, 2);
});

const AUDIO_PART: ContentPart = {
  type: "audio",
  path: "sound.wav",
  mimeType: "audio/wav",
  bytes: 1_000,
  durationSec: 10,
  contentHash: "audio-hash",
};
const VIDEO_PART: ContentPart = {
  type: "video",
  path: "clip.mp4",
  mimeType: "video/mp4",
  bytes: 2_000,
  resolution: "low",
  fps: 1,
  layers: ["frames"],
  durationSec: 2,
  contentHash: "video-hash",
};
const PDF_PART: ContentPart = {
  type: "pdf",
  path: "doc.pdf",
  mimeType: "application/pdf",
  bytes: 3_000,
  resolution: "low",
  pageCount: 2,
  contentHash: "pdf-hash",
};

function imagePart(
  filePath: string,
  resolution: "low" | "ultra_high" = "low",
): ContentPart {
  return {
    type: "image",
    path: filePath,
    mimeType: "image/png",
    bytes: 68,
    resolution,
    contentHash: `hash-${filePath}`,
  };
}

test("медиа-элементы в per_item: каждый идёт отдельным батчем и не смешивается", () => {
  const plan = planBatches({
    modelAlias: "gemini2",
    limits: limits(),
    rubric: { questions: ONE_BOOL },
    items: [
      { id: "text", content: "обычный текст" },
      { id: "sound.wav", content: "[media audio/wav]", media: [AUDIO_PART] },
      { id: "clip.mp4", content: "[media video/mp4]", media: [VIDEO_PART] },
      { id: "doc.pdf", content: "[media application/pdf]", media: [PDF_PART] },
      { id: "frame.png", content: "[media image/png]", media: [imagePart("frame.png")] },
    ],
  });

  // 1 текстовый батч + по одному батчу на каждый медиа-элемент.
  assert.equal(plan.batches.length, 5);
  const mediaBatches = plan.batches.filter((batch) => batch.media !== undefined);
  assert.equal(mediaBatches.length, 4);
  for (const batch of mediaBatches) {
    assert.equal(batch.items.length, 1);
    assert.equal(batch.media?.length, 1);
  }
  for (const batch of plan.batches) {
    const mediaItems = batch.items.filter(
      (item) => (item.media?.length ?? 0) > 0,
    );
    if (mediaItems.length > 0) {
      assert.equal(batch.items.length, 1);
    }
  }
  assert.equal(plan.skipped.length, 0);
});

test("медиа-токены входят в estimatedTokens и perQuestionTokens один раз", () => {
  const withoutMedia = planBatches({
    modelAlias: "gemini2",
    limits: limits(),
    rubric: { questions: ONE_BOOL },
    items: [{ id: "frame.png", content: "[media image/png]" }],
  });
  const withMedia = planBatches({
    modelAlias: "gemini2",
    limits: limits(),
    rubric: { questions: ONE_BOOL },
    items: [
      { id: "frame.png", content: "[media image/png]", media: [imagePart("frame.png")] },
    ],
  });

  // image low = 256 токенов (tokenizer.ts).
  assert.equal(
    withMedia.estimatedTokens,
    withoutMedia.estimatedTokens + 256,
  );
  assert.equal(withMedia.batches[0]?.media?.length, 1);
  assert.equal(withoutMedia.batches[0]?.media, undefined);
});

test("медиа-элемент, не влезающий в окно, помечается skipped_too_large", () => {
  const plan = planBatches({
    modelAlias: "gemini2",
    limits: limits({ contextWindow: 1_200, perQuestionWindow: 1_200 }),
    rubric: { questions: ONE_BOOL },
    items: [
      {
        id: "huge.png",
        content: "[media image/png]",
        media: [imagePart("huge.png", "ultra_high")],
      },
      {
        id: "small.png",
        content: "[media image/png]",
        media: [imagePart("small.png", "low")],
      },
    ],
  });

  // ultra_high = 4 × 529 = 2116 токенов > safe 960; low = 256 влезает.
  assert.equal(plan.batches.length, 1);
  assert.equal(plan.batches[0]?.items[0]?.id, "small.png");
  assert.equal(plan.skipped.length, 1);
  assert.equal(plan.skipped[0]?.itemId, "huge.png");
  assert.equal(plan.skipped[0]?.reason, "skipped_too_large");
  assert.ok((plan.skipped[0]?.estimatedTokens ?? 0) > 960);
});

test("дробление по вопросам не разрезает медиа: 5 вопросов при лимите 2 — 3 батча", () => {
  const plan = planBatches({
    modelAlias: "gemini2",
    limits: limits({ maxQuestionsPerRequest: 2 }),
    rubric: {
      questions: {
        q1: { type: "bool", instructions: "Первый?" },
        q2: { type: "bool", instructions: "Второй?" },
        q3: { type: "bool", instructions: "Третий?" },
        q4: { type: "bool", instructions: "Четвёртый?" },
        q5: { type: "bool", instructions: "Пятый?" },
      },
    },
    items: [
      { id: "sound.wav", content: "[media audio/wav]", media: [AUDIO_PART] },
    ],
  });

  assert.deepEqual(
    plan.batches.map((batch) => Object.keys(batch.questions).length),
    [2, 2, 1],
  );
  assert.equal(plan.questionsPerItem, 5);
  for (const batch of plan.batches) {
    assert.equal(batch.items.length, 1);
    assert.equal(batch.media?.length, 1);
    assert.equal(batch.media?.[0], AUDIO_PART);
  }
});

test("whole-батч с несколькими изображениями: один батч и state [text, image, image]", async () => {
  const first = imagePart("frames/a.png");
  const second = imagePart("frames/b.png");
  const plan = planBatches({
    modelAlias: "gemini2",
    limits: limits(),
    rubric: { questions: ONE_BOOL },
    items: [
      {
        id: "whole",
        content: "--- frames/a.png (seq 0) ---\n[media]\n\n--- frames/b.png (seq 1) ---\n[media]",
        media: [first, second],
      },
    ],
  });

  assert.equal(plan.batches.length, 1);
  assert.deepEqual(plan.batches[0]?.media, [first, second]);
  const provider = new StubProvider(async (request) => okResponse(request));
  const result = await runPlan(plan, provider);
  assert.equal(result.answers.length, 1);
  assert.equal(provider.calls.length, 1);
  const state = provider.calls[0]?.state ?? [];
  assert.equal(state.length, 3);
  assert.equal(state[0]?.type, "text");
  assert.equal(state[1], first);
  assert.equal(state[2], second);
  assert.match(joinTextParts(state), /--- frames\/a\.png \(seq 0\) ---/);
});

test("orderedParts: stateParts сохраняет чередование text/media и передаётся провайдеру", async () => {
  const firstImage = imagePart("first.png", "low");
  const secondImage = imagePart("second.png", "ultra_high");
  const orderedParts: ContentPart[] = [
    { type: "text", text: "Первый текст" },
    firstImage,
    { type: "text", text: "Второй текст" },
    secondImage,
  ];
  const plan = planBatches({
    modelAlias: "gemini2",
    limits: limits(),
    rubric: { questions: ONE_BOOL },
    items: [
      {
        id: "media",
        content: "Первый текст\n[media]\nВторой текст\n[media]",
        media: [firstImage, secondImage],
        orderedParts,
      },
    ],
  });

  assert.equal(plan.batches.length, 1);
  const batch = plan.batches[0];
  assert.ok(batch);
  assert.deepEqual(batch.stateParts, orderedParts);
  assert.deepEqual(batch.media, [firstImage, secondImage]);
  assert.match(batch.state, /Первый текст/);
  assert.match(batch.state, /Второй текст/);

  const provider = new StubProvider(async (request) => okResponse(request));
  const result = await runPlan(plan, provider);
  assert.equal(result.answers.length, 1);
  assert.deepEqual(provider.calls[0]?.state, orderedParts);
});

test("splitting/rebuild: safety-деление не теряет stateParts из orderedParts", async () => {
  const orderedA: ContentPart[] = [
    { type: "text", text: "A0" },
    imagePart("a.png"),
    { type: "text", text: "A1" },
  ];
  const orderedB: ContentPart[] = [
    { type: "text", text: "B0" },
    imagePart("b.png"),
    { type: "text", text: "B1" },
  ];
  const rubric = { questions: ONE_BOOL };
  const plan: BatchPlan = {
    modelAlias: "gemini2",
    rubric,
    batches: [
      {
        index: 0,
        modelAlias: "gemini2",
        items: [
          {
            id: "a",
            apiId: "a",
            content: "a",
            media: [orderedA[1] as ContentPart],
            orderedParts: orderedA,
          },
          {
            id: "b",
            apiId: "b",
            content: "b",
            media: [orderedB[1] as ContentPart],
            orderedParts: orderedB,
          },
        ],
        questionIds: ["is_code"],
        state: "fallback",
        questions: {
          a__is_code: ONE_BOOL["is_code"] as QuestionDef,
          b__is_code: ONE_BOOL["is_code"] as QuestionDef,
        },
        refs: {
          a__is_code: { itemId: "a", questionId: "is_code" },
          b__is_code: { itemId: "b", questionId: "is_code" },
        },
        estimatedTokens: 10,
      },
    ],
    skipped: [],
    questionsPerItem: 1,
    estimatedTokens: 10,
  };

  let calls = 0;
  const provider = new StubProvider(async (request) => {
    calls += 1;
    if (calls === 1) {
      throw new ProviderError("safety_blocked", "safety", {
        status: 400,
        retryable: false,
      });
    }
    return okResponse(request);
  });
  const result = await runPlan(plan, provider);

  assert.equal(provider.calls.length, 3);
  assert.equal(result.answers.length, 2);
  assert.equal(result.blocked.length, 0);
  assert.deepEqual(provider.calls[1]?.state, orderedA);
  assert.deepEqual(provider.calls[2]?.state, orderedB);
});

test("медиа-батчи исполняются с общим потолком параллельности", async () => {
  const plan = planBatches({
    modelAlias: "gemini2",
    limits: limits(),
    rubric: { questions: ONE_BOOL },
    items: [0, 1, 2, 3].map((index) => ({
      id: `frame_${index}.png`,
      content: `[media image/png ${index}]`,
      media: [imagePart(`frame_${index}.png`)],
    })),
  });
  assert.equal(plan.batches.length, 4);
  const provider = new StubProvider(async (request) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return okResponse(request);
  });

  const result = await runPlan(plan, provider, { concurrency: 2 });

  assert.equal(result.answers.length, 4);
  assert.equal(result.batchesTotal, 4);
  assert.equal(provider.maxActive, 2);
  for (const call of provider.calls) {
    assert.equal(call.state.length, 2);
    assert.equal(call.state[0]?.type, "text");
    assert.equal(call.state[1]?.type, "image");
  }
});

test("лимиты jev учитывают двойной потолок одного вопроса", () => {
  const jev = batchLimitsFor(getModel("jev", "polza"));
  const ms = batchLimitsFor(getModel("ms", "polza"));

  assert.equal(jev.contextWindow, 64_000);
  assert.equal(jev.perQuestionWindow, 32_000);
  assert.equal(ms.perQuestionWindow, 32_768);
});
