import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DecisionEngine,
  EngineError,
  loadRubric,
  resolveItemStatus,
} from "./engine.js";
import type { AppConfig } from "./config.js";
import { ProviderError } from "./providers/types.js";
import type {
  CatalogModelInfo,
  DecisionProvider,
  NormalizedAnswer,
  ProviderBatchRequest,
  ProviderBatchResponse,
} from "./providers/types.js";
import { SourceError } from "./sources.js";
import { joinTextParts } from "./media.js";
import { RunStore } from "./store.js";
import type { QuestionDef } from "./schema.js";

function makeRoot(): string {
  return mkdtempSync(path.join(tmpdir(), "decide-engine-"));
}

function makeConfig(root: string): AppConfig {
  return {
    provider: {
      name: "polza",
      apiKey: "stub-key",
      baseUrl: "https://example.test/api/v1",
      decisionsUrl: "https://example.test/api/v1/systemone",
      catalogUrl: "https://example.test/api/v1/models/catalog",
    },
    defaultModel: "ms",
    dbPath: path.join(root, "runs.sqlite"),
    allowedRoot: root,
    maxConcurrency: 2,
    timeoutMs: 5_000,
  };
}

function makeGoogleConfig(root: string): AppConfig {
  const base = makeConfig(root);
  return {
    ...base,
    provider: {
      ...base.provider,
      name: "google",
      decisionsUrl: "https://example.test/v1beta/decisions",
      catalogUrl: "https://example.test/v1beta/models",
    },
    defaultModel: "gemini2",
  };
}

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("0000000d49484452", "hex"),
  Buffer.alloc(16, 0),
]);
const WAV_BYTES = Buffer.concat([
  Buffer.from("RIFF", "latin1"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WAVEfmt ", "latin1"),
  Buffer.alloc(24, 0),
]);
const PDF_BYTES = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
    "3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n%%EOF\n",
  "latin1",
);
const MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x20]),
  Buffer.from("ftypisom", "latin1"),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from("isomiso2avc1mp41", "latin1"),
  Buffer.alloc(16, 0),
]);

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function writeMediaFile(root: string, relativePath: string, bytes: Buffer): void {
  const absolute = path.join(root, relativePath);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, bytes);
}

const RUBRIC = {
  name: "engine_test",
  questions: {
    quality: {
      type: "score",
      instructions: "Насколько фрагмент понятен?",
      levels: ["плохо", "средне", "хорошо"],
    },
    is_code: { type: "bool", instructions: "Это программный код?" },
  },
};

function answerFor(question: QuestionDef): NormalizedAnswer {
  if (question.type === "score") {
    return {
      type: "score",
      status: "ok",
      score: 1.5,
      confidence: 0.9,
      confidenceSource: "provider",
      probabilities: [0.1, 0.2, 0.7],
    };
  }
  if (question.type === "bool") {
    return {
      type: "bool",
      status: "ok",
      prob: 0.8,
      confidence: 0.8,
      confidenceSource: "max_prob",
    };
  }
  throw new Error(`Неожиданный вопрос: ${question.type}`);
}

function okayResponse(
  request: ProviderBatchRequest,
  usage = { inputTokens: 100, outputTokens: 2, costRub: 0.001 },
): ProviderBatchResponse {
  const answers: Record<string, NormalizedAnswer> = {};
  for (const [key, question] of Object.entries(request.questions)) {
    answers[key] = answerFor(question);
  }
  return {
    answers,
    rawAnswers: {},
    usage,
    latencyMs: 1,
    responseModel: "stub-1.0",
  };
}

class StubProvider implements DecisionProvider {
  readonly name: string;
  readonly calls: ProviderBatchRequest[] = [];

  constructor(
    private readonly handler: (
      request: ProviderBatchRequest,
    ) => Promise<ProviderBatchResponse> | ProviderBatchResponse,
    name = "polza",
  ) {
    this.name = name;
  }

  async decide(request: ProviderBatchRequest): Promise<ProviderBatchResponse> {
    this.calls.push(request);
    return this.handler(request);
  }

  async fetchCatalog(): Promise<CatalogModelInfo[]> {
    return [];
  }
}

function makeEngine(
  config: AppConfig,
  provider?: DecisionProvider,
  lookupHost?: (host: string) => Promise<string[]>,
): DecisionEngine {
  let counter = 0;
  return new DecisionEngine({
    config,
    provider,
    now: () => new Date("2026-11-22T10:00:00Z"),
    runIdSuffix: () => String((counter += 1)).padStart(4, "0"),
    ...(lookupHost === undefined ? {} : { lookupHost }),
  });
}

test("dry_run считает план без сети и без создания БД", async () => {
  const root = makeRoot();
  try {
    const config = makeConfig(root);
    const provider = new StubProvider(() => {
      throw new Error("dry_run не должен ходить в сеть");
    });
    const engine = makeEngine(config, provider);
    try {
      const result = await engine.runDecision({
        source: {
          type: "text",
          items: [
            { id: "a", content: "функция add" },
            { id: "b", content: "обычный текст" },
          ],
        },
        rubric: RUBRIC,
        dry_run: true,
      });

      assert.equal(result.status, "dry_run");
      assert.equal(result.run_id, null);
      assert.equal(result.stats.items_total, 2);
      assert.equal(result.stats.items_processed, 0);
      assert.equal(result.stats.batches_total, 1);
      assert.equal(result.stats.provider_meta, null);
      assert.equal(result.plan?.batches, 1);
      assert.ok((result.plan?.estimated_tokens ?? 0) > 0);
      assert.equal(provider.calls.length, 0);
      assert.equal(existsSync(config.dbPath), false);
      assert.deepEqual(result.summary, {});
      assert.deepEqual(result.top_items, []);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("живой прогон сохраняет прогон, ответы и компактную сводку", async () => {
  const root = makeRoot();
  try {
    const config = makeConfig(root);
    const provider = new StubProvider((request) => okayResponse(request));
    const engine = makeEngine(config, provider);
    const source = {
      type: "text" as const,
      items: [
        { id: "item_a", content: "function add(a, b) { return a + b; }" },
        { id: "item_b", content: "просто текст без кода" },
      ],
    };

    let runId: string | null = null;
    try {
      const result = await engine.runDecision({ source, rubric: RUBRIC });
      runId = result.run_id;

      assert.ok(result.run_id);
      assert.equal(result.status, "completed");
      assert.equal(result.dry_run, false);
      assert.equal(result.stats.items_total, 2);
      assert.equal(result.stats.items_processed, 2);
      assert.equal(result.stats.items_skipped, 0);
      assert.equal(result.stats.batches_total, 1);
      assert.equal(result.stats.input_tokens, 100);
      assert.equal(result.stats.output_tokens, 2);
      assert.equal(result.stats.cost_rub, 0.001);
      assert.equal(provider.calls.length, 1);

      assert.equal(result.summary["quality"]?.type, "score");
      const scoreSummary = result.summary["quality"];
      assert.ok(scoreSummary?.type === "score");
      assert.equal(scoreSummary.avg, 1.5);
      assert.equal(scoreSummary.count, 2);
      // Бакеты score считаются по индексу уровня из probabilities (0.7 → уровень 2).
      assert.deepEqual(scoreSummary.buckets, { "2": 2 });

      assert.equal(result.top_items.length, 2);
      assert.equal(result.top_items[0]?.item_id, "item_a");
      assert.equal(result.top_items[0]?.answers["quality"]?.score, 1.5);
    } finally {
      engine.close();
    }

    const store = new RunStore(config.dbPath);
    try {
      const run = store.getRun(runId ?? "");
      assert.ok(run);
      assert.equal(run.status, "completed");
      assert.equal(run.itemsProcessed, 2);
      assert.equal(run.inputTokens, 100);
      assert.equal(run.provider, "polza");
      assert.equal(run.modelAlias, "ms");
      // Версия ответившей модели доходит из провайдера до хранилища.
      assert.equal(run.responseModel, "stub-1.0");

      const items = store.listItems(runId ?? "");
      assert.deepEqual(
        items.map((item) => [item.itemId, item.status]),
        [
          ["item_a", "ok"],
          ["item_b", "ok"],
        ],
      );
      assert.equal(store.listAnswers(runId ?? "").length, 4);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("safety-блокировка даёт partial: элемент изолирован, остальные сохранены", async () => {
  const root = makeRoot();
  try {
    const config = makeConfig(root);
    const provider = new StubProvider((request) => {
      if (joinTextParts(request.state).includes("токсичный")) {
        throw new ProviderError("safety_blocked", "content_blocked", {
          status: 400,
          retryable: false,
        });
      }
      return okayResponse(request);
    });
    const engine = makeEngine(config, provider);
    let runId: string | null = null;

    try {
      const result = await engine.runDecision({
        source: {
          type: "text",
          items: [
            { id: "good", content: "обычный фрагмент" },
            { id: "toxic", content: "токсичный фрагмент" },
          ],
        },
        rubric: RUBRIC,
      });
      runId = result.run_id;

      assert.equal(result.status, "partial");
      assert.equal(result.stats.items_processed, 1);
      assert.equal(result.stats.items_blocked, 1);
      assert.equal(provider.calls.length, 3);
    } finally {
      engine.close();
    }

    const store = new RunStore(config.dbPath);
    try {
      const items = store.listItems(runId ?? "");
      assert.deepEqual(
        items.map((item) => [item.itemId, item.status]),
        [
          ["good", "ok"],
          ["toxic", "safety_blocked"],
        ],
      );
      const blocked = store
        .listAnswers(runId ?? "", ["toxic"])
        .map((answer) => answer.status);
      assert.deepEqual(blocked, ["safety_blocked", "safety_blocked"]);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ошибка bad_request помечает прогон failed и сохраняет summary ошибки", async () => {
  const root = makeRoot();
  try {
    const config = makeConfig(root);
    const provider = new StubProvider(() => {
      throw new ProviderError("bad_request", "BAD_REQUEST: переполнение", {
        status: 400,
        retryable: false,
        traceId: "trace-failed",
      });
    });
    const engine = makeEngine(config, provider);
    let runId: string | null = null;
    try {
      const result = await engine.runDecision({
        source: { type: "text", items: [{ id: "i1", content: "x" }] },
        rubric: RUBRIC,
      });
      runId = result.run_id;

      assert.equal(result.status, "failed");
      assert.equal(result.stats.items_processed, 0);
    } finally {
      engine.close();
    }

    const store = new RunStore(config.dbPath);
    try {
      const run = store.getRun(runId ?? "");
      assert.ok(run);
      assert.equal(run.status, "failed");
      assert.match(run.errorSummary ?? "", /bad_request/);
      assert.match(run.errorSummary ?? "", /trace-failed/);
      assert.equal(store.listItems(runId ?? "")[0]?.status, "error");
      assert.equal(store.listItems(runId ?? "")[0]?.errorCode, "bad_request");
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scope=whole склеивает источник в один элемент и один запрос", async () => {
  const root = makeRoot();
  try {
    const config = makeConfig(root);
    const provider = new StubProvider((request) => okayResponse(request));
    const engine = makeEngine(config, provider);
    try {
      const result = await engine.runDecision({
        source: {
          type: "text",
          items: [
            { id: "a", content: "первый" },
            { id: "b", content: "второй" },
          ],
        },
        rubric: RUBRIC,
        scope: "whole",
      });

      assert.equal(result.stats.items_total, 1);
      assert.equal(result.stats.items_processed, 1);
      assert.equal(provider.calls.length, 1);
      assert.match(joinTextParts(provider.calls[0]?.state ?? []), /--- a \(seq 0\) ---/);
      assert.match(joinTextParts(provider.calls[0]?.state ?? []), /--- b \(seq 1\) ---/);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("пустой источник даёт пустой completed-прогон без вызовов провайдера", async () => {
  const root = makeRoot();
  try {
    const config = makeConfig(root);
    const provider = new StubProvider((request) => okayResponse(request));
    const engine = makeEngine(config, provider);
    try {
      const result = await engine.runDecision({
        source: { type: "glob", pattern: "**/*.nomatch" },
        rubric: RUBRIC,
      });

      assert.equal(result.status, "completed");
      assert.equal(result.stats.items_total, 0);
      assert.equal(result.stats.items_processed, 0);
      assert.equal(result.stats.batches_total, 0);
      assert.equal(provider.calls.length, 0);
      assert.deepEqual(result.top_items, []);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("from_run второго этапа берёт цели из прошлого прогона и соседей", async () => {
  const root = makeRoot();
  try {
    const config = makeConfig(root);
    const provider = new StubProvider((request) => {
      const answers: Record<string, NormalizedAnswer> = {};
      for (const key of Object.keys(request.questions)) {
        // Ключ вопроса — `item_id__question_id`, поэтому оценка своя у каждого шага.
        const score = key.startsWith("item_bad") ? 2.5 : 0.2;
        answers[key] = {
          type: "score",
          status: "ok",
          score,
          confidence: 0.9,
          confidenceSource: "provider",
          probabilities: score > 1 ? [0, 0.1, 0.9] : [0.9, 0.1, 0],
        };
      }
      return {
        answers,
        rawAnswers: {},
        usage: { inputTokens: 50, outputTokens: 1, costRub: 0.0005 },
        latencyMs: 1,
        responseModel: "stub-1.0",
      };
    });
    const rubric = {
      questions: {
        problem: {
          type: "score",
          instructions: "Насколько серьезна проблема?",
          levels: ["нет", "мелкая", "серьёзная"],
        },
      },
    };
    const engine = makeEngine(config, provider);
    let firstRunId: string | null = null;
    let secondRun: Awaited<ReturnType<DecisionEngine["runDecision"]>> | null = null;

    try {
      const first = await engine.runDecision({
        source: {
          type: "text",
          items: [
            { id: "item_a", content: "обычный шаг" },
            { id: "item_bad", content: "bad: сломанный шаг" },
            { id: "item_c", content: "ещё один обычный шаг" },
          ],
        },
        rubric,
      });
      firstRunId = first.run_id;
      assert.equal(first.status, "completed");

      secondRun = await engine.runDecision({
        source: {
          type: "from_run",
          run_id: first.run_id ?? "",
          where: {
            conditions: [
              { question_id: "problem", field: "score", op: ">=", value: 1 },
            ],
          },
          context_window: 1,
        },
        rubric,
      });

      assert.equal(secondRun.stats.items_total, 1);
      assert.equal(secondRun.stats.items_processed, 1);
      assert.equal(secondRun.top_items[0]?.item_id, "item_bad");
      const secondState = joinTextParts(provider.calls[1]?.state ?? []);
      assert.match(secondState, /--- CONTEXT BEFORE \[item_a\] ---/);
      assert.match(
        secondState,
        /=== TARGET ITEM \[item_bad\] \(EVALUATE THIS ITEM\) ===/,
      );
      assert.match(secondState, /--- CONTEXT AFTER \[item_c\] ---/);
    } finally {
      engine.close();
    }

    const store = new RunStore(config.dbPath);
    try {
      const parent = store.getRun(firstRunId ?? "");
      assert.ok(parent);
      const run = store.getRun(secondRun?.run_id ?? "");
      assert.ok(run);
      assert.equal(run.parentRunId, firstRunId);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("queryRun и listModels работают поверх сохранённого прогона", async () => {
  const root = makeRoot();
  try {
    const config = makeConfig(root);
    const provider = new StubProvider((request) => okayResponse(request));
    const engine = makeEngine(config, provider);
    try {
      const run = await engine.runDecision({
        source: {
          type: "text",
          items: [
            { id: "item_a", content: "function add(a, b) { return a + b; }" },
            { id: "item_b", content: "просто текст" },
          ],
        },
        rubric: RUBRIC,
      });
      assert.ok(run.run_id);

      const filtered = await engine.queryRun({
        action: "filter",
        run_id: run.run_id,
        where: {
          conditions: [{ question_id: "quality", field: "score", op: ">=", value: 1 }],
        },
      });
      assert.equal(filtered.action, "filter");
      assert.equal(filtered.result.items.length, 2);

      const aggregated = await engine.queryRun({
        action: "aggregate",
        run_id: run.run_id,
      });
      assert.equal(aggregated.action, "aggregate");
      assert.equal(aggregated.result.itemsTotal, 2);

      const inspected = await engine.queryRun({
        action: "inspect",
        run_id: run.run_id,
        item_ids: ["item_a"],
      });
      assert.equal(inspected.action, "inspect");
      assert.equal(inspected.result.contentTruncated, false);
      assert.equal(
        inspected.result.items[0]?.content,
        "function add(a, b) { return a + b; }",
      );

      const compared = await engine.queryRun({
        action: "compare",
        run_id: run.run_id,
        compare_run_id: run.run_id,
      });
      assert.equal(compared.action, "compare");
      assert.equal(compared.result.questions["quality"]?.agreement, 1);

      const models = engine.listModels();
      assert.equal(models.active_provider, "polza");
      assert.equal(models.default_model, "ms");
      assert.equal(models.models.length, 5);
      assert.equal(
        models.models.find((model) => model.alias === "gemini")?.max_score_levels,
        255,
      );
      assert.ok(models.presets.includes("rubrics/logs_triage.json"));
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("движок отвергает плохую рубрику, чужого провайдера и отсутствие провайдера", async () => {
  const root = makeRoot();
  try {
    const config = makeConfig(root);
    const engine = makeEngine(config);
    try {
      await assert.rejects(
        engine.runDecision({
          source: { type: "text", items: [{ id: "a", content: "x" }] },
          rubric: { questions: {} },
        }),
        (error: unknown) =>
          error instanceof EngineError && error.code === "invalid_rubric",
      );

      await assert.rejects(
        engine.runDecision({
          source: { type: "text", items: [{ id: "a", content: "x" }] },
          rubric: RUBRIC,
          provider: "openrouter",
        }),
        (error: unknown) =>
          error instanceof EngineError && error.code === "provider_mismatch",
      );

      await assert.rejects(
        engine.runDecision({
          source: { type: "text", items: [{ id: "a", content: "x" }] },
          rubric: RUBRIC,
        }),
        (error: unknown) =>
          error instanceof EngineError && error.code === "provider_required",
      );
      assert.equal(existsSync(config.dbPath), false);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("движок не читает файл за пределами DECIDE_ALLOWED_ROOT", async () => {
  const base = makeRoot();
  const root = path.join(base, "root");
  try {
    mkdirSync(root);
    writeFileSync(path.join(base, "secret.txt"), "secret");
    const config = makeConfig(root);
    const provider = new StubProvider((request) => okayResponse(request));
    const engine = makeEngine(config, provider);

    try {
      await assert.rejects(
        engine.runDecision({
          source: { type: "file", path: "../secret.txt" },
          rubric: RUBRIC,
        }),
        (error: unknown) =>
          error instanceof SourceError && error.code === "path_outside_root",
      );
    } finally {
      engine.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("сбой сохранения ответов не оставляет прогон в running", async () => {
  const root = makeRoot();
  const store = new RunStore(path.join(root, "runs.sqlite"));
  try {
    const config = makeConfig(root);
    const provider = new StubProvider((request) => okayResponse(request));

    // Имитируем отказ хранилища ровно на записи ответов.
    store.saveAnswers = () => {
      throw new Error("store down");
    };

    const engine = new DecisionEngine({ config, provider, store });
    let runId: string | null = null;
    try {
      const result = await engine.runDecision({
        source: { type: "text", items: [{ id: "a", content: "x" }] },
        rubric: RUBRIC,
      });
      runId = result.run_id;
      assert.equal(result.status, "failed");
      assert.equal(result.stats.items_processed, 0);
    } finally {
      engine.close();
    }

    const run = store.getRun(runId ?? "");
    assert.ok(run);
    assert.notEqual(run.status, "running");
    assert.equal(run.status, "failed");
    assert.match(run.errorSummary ?? "", /store down/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("приоритет статусов элемента: error > safety_blocked > ok", () => {
  assert.equal(resolveItemStatus("pending", "ok"), "ok");
  assert.equal(resolveItemStatus("skipped_too_large", "ok"), "ok");
  assert.equal(resolveItemStatus("ok", "safety_blocked"), "safety_blocked");
  assert.equal(resolveItemStatus("safety_blocked", "ok"), "safety_blocked");
  assert.equal(resolveItemStatus("safety_blocked", "error"), "error");
  assert.equal(resolveItemStatus("error", "ok"), "error");
  assert.equal(resolveItemStatus("error", "error"), "error");
});

test("счётчики исключающие: skipped и ok не превышают items_total", async () => {
  const root = makeRoot();
  try {
    const config = makeConfig(root);
    const provider = new StubProvider((request) => okayResponse(request));
    const engine = makeEngine(config, provider);
    let runId: string | null = null;
    try {
      const result = await engine.runDecision({
        source: {
          type: "text",
          items: [
            { id: "huge", content: "ж".repeat(150_000) },
            { id: "small", content: "короткий фрагмент" },
          ],
        },
        rubric: RUBRIC,
      });
      runId = result.run_id;

      assert.equal(result.status, "partial");
      assert.equal(result.stats.items_total, 2);
      assert.equal(result.stats.items_processed, 1);
      assert.equal(result.stats.items_skipped, 1);
      assert.equal(result.stats.items_blocked, 0);
      assert.ok(
        result.stats.items_processed +
          result.stats.items_skipped +
          result.stats.items_blocked <=
          result.stats.items_total,
      );
      assert.equal(provider.calls.length, 1);
    } finally {
      engine.close();
    }

    const store = new RunStore(config.dbPath);
    try {
      assert.deepEqual(
        store.listItems(runId ?? "").map((item) => [item.itemId, item.status]),
        [
          ["huge", "skipped_too_large"],
          ["small", "ok"],
        ],
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("пресет рубрики не читается через ссылку за пределы rubrics/", async (t) => {
  const base = makeRoot();
  const root = path.join(base, "rubrics");
  const outside = path.join(base, "outside");
  const link = path.join(root, "link");
  try {
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(path.join(root, "preset.json"), JSON.stringify(RUBRIC));
    writeFileSync(path.join(outside, "evil.json"), JSON.stringify(RUBRIC));

    assert.deepEqual(loadRubric("preset.json", root), RUBRIC);
    assert.throws(
      () => loadRubric("../evil.json", root),
      (error: unknown) =>
        error instanceof EngineError && error.code === "invalid_rubric",
    );

    let linked = false;
    try {
      symlinkSync(outside, link, "junction");
      linked = true;
    } catch {
      linked = false;
    }
    if (!linked) {
      t.skip("junction недоступен в этой среде");
      return;
    }

    assert.throws(
      () => loadRubric("link/evil.json", root),
      (error: unknown) =>
        error instanceof EngineError && error.code === "invalid_rubric",
    );
  } finally {
    // Снимаем ссылку как ссылку, не заходя внутрь неё.
    try {
      rmdirSync(link);
    } catch {
      // ссылки уже нет
    }
    rmSync(base, { recursive: true, force: true });
  }
});

test("dry_run media: считает медиа-токены без сети и без создания БД", async () => {
  const root = makeRoot();
  try {
    writeMediaFile(root, "frame.png", PNG_BYTES);
    const config = makeGoogleConfig(root);
    const provider = new StubProvider(() => {
      throw new Error("dry_run не должен ходить в сеть");
    }, "google");
    const engine = makeEngine(config, provider);
    try {
      const result = await engine.runDecision({
        source: { type: "media", path: "frame.png", resolution: "low" },
        rubric: RUBRIC,
        dry_run: true,
      });

      assert.equal(result.status, "dry_run");
      assert.equal(result.run_id, null);
      assert.equal(result.stats.items_total, 1);
      assert.equal(result.stats.batches_total, 1);
      assert.equal(result.plan?.batches, 1);
      // 256 токенов image low + state/questions + overhead 280.
      assert.ok((result.plan?.estimated_tokens ?? 0) > 500);
      assert.equal(provider.calls.length, 0);
      assert.equal(existsSync(config.dbPath), false);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("живой прогон media per_item: meta.parts без base64, content_hash и state провайдера", async () => {
  const root = makeRoot();
  try {
    writeMediaFile(root, "image.png", PNG_BYTES);
    writeMediaFile(root, "sound.wav", WAV_BYTES);
    const config = makeGoogleConfig(root);
    const provider = new StubProvider(
      (request) => okayResponse(request),
      "google",
    );
    const engine = makeEngine(config, provider);
    let runId: string | null = null;
    try {
      const result = await engine.runDecision({
        source: { type: "media", paths: ["image.png", "sound.wav"] },
        rubric: RUBRIC,
      });
      runId = result.run_id;

      assert.equal(result.status, "completed");
      assert.equal(result.stats.items_total, 2);
      assert.equal(result.stats.items_processed, 2);
      assert.equal(result.stats.batches_total, 2);
      assert.equal(provider.calls.length, 2);

      const paths: string[] = [];
      for (const call of provider.calls) {
        assert.equal(call.state[0]?.type, "text");
        assert.equal(call.state.length, 2);
        const mediaPart = call.state[1];
        assert.ok(mediaPart !== undefined);
        assert.notEqual(mediaPart.type, "text");
        if (mediaPart.type !== "text") paths.push(mediaPart.path ?? "");
      }
      paths.sort();
      assert.deepEqual(paths, ["image.png", "sound.wav"]);
    } finally {
      engine.close();
    }

    const store = new RunStore(config.dbPath);
    try {
      const items = store.listItems(runId ?? "");
      assert.deepEqual(
        items.map((item) => item.itemId).sort(),
        ["image.png", "sound.wav"],
      );
      for (const item of items) {
        assert.match(item.contentHash, /^[0-9a-f]{64}$/);
        assert.ok((item.preview ?? "").startsWith("[media "));
        const meta = JSON.parse(item.metaJson ?? "{}") as {
          parts?: Array<Record<string, unknown>>;
        };
        assert.ok(Array.isArray(meta.parts));
        assert.equal(meta.parts?.length, 1);
        const part = meta.parts?.[0];
        assert.ok(part);
        assert.equal(part["path"], item.itemId);
        assert.equal(typeof part["mimeType"], "string");
        assert.equal(typeof part["bytes"], "number");
        assert.equal(part["contentHash"], item.contentHash);
        const serialized = item.metaJson ?? "";
        assert.equal(serialized.includes("base64"), false);
      }
      assert.equal(
        items.some((item) =>
          (item.metaJson ?? "").includes(PNG_BYTES.toString("base64")),
        ),
        false,
      );
      assert.equal(
        items.some((item) =>
          (item.metaJson ?? "").includes(WAV_BYTES.toString("base64")),
        ),
        false,
      );
      const byId = new Map(items.map((item) => [item.itemId, item]));
      assert.equal(byId.get("image.png")?.contentHash, sha256(PNG_BYTES));
      assert.equal(byId.get("sound.wav")?.contentHash, sha256(WAV_BYTES));
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scope whole media: 2 кадра PNG — 1 элемент, 1 батч и 2 image parts в state", async () => {
  const root = makeRoot();
  try {
    writeMediaFile(root, "frames/a.png", PNG_BYTES);
    writeMediaFile(root, "frames/b.png", PNG_BYTES);
    const config = makeGoogleConfig(root);
    const provider = new StubProvider(
      (request) => okayResponse(request),
      "google",
    );
    const engine = makeEngine(config, provider);
    let runId: string | null = null;
    try {
      const result = await engine.runDecision({
        source: {
          type: "media",
          paths: ["frames/a.png", "frames/b.png"],
          resolution: "low",
        },
        rubric: RUBRIC,
        scope: "whole",
      });
      runId = result.run_id;

      assert.equal(result.status, "completed");
      assert.equal(result.stats.items_total, 1);
      assert.equal(result.stats.items_processed, 1);
      assert.equal(result.stats.batches_total, 1);
      assert.equal(provider.calls.length, 1);
      const state = provider.calls[0]?.state ?? [];
      assert.equal(state.length, 3);
      assert.equal(state[0]?.type, "text");
      const mediaParts = state.slice(1);
      assert.deepEqual(
        mediaParts.map((part) => (part.type === "text" ? "" : part.path)),
        ["frames/a.png", "frames/b.png"],
      );
      assert.match(
        joinTextParts(state),
        /--- frames\/a\.png \(seq 0\) ---/,
      );
    } finally {
      engine.close();
    }

    const store = new RunStore(config.dbPath);
    try {
      const items = store.listItems(runId ?? "");
      assert.equal(items.length, 1);
      const item = items[0];
      assert.ok(item);
      assert.equal(item.itemId, "whole");
      assert.equal(item.sourceRef, "frames/a.png");
      assert.match(item.contentHash, /^[0-9a-f]{64}$/);
      assert.ok((item.preview ?? "").includes("[media image/png"));
      const meta = JSON.parse(item.metaJson ?? "{}") as {
        source_items?: string[];
        parts?: Array<{ type: string; path: string }>;
      };
      assert.deepEqual(meta.source_items, ["frames/a.png", "frames/b.png"]);
      assert.equal(meta.parts?.length, 2);
      assert.deepEqual(
        meta.parts?.map((part) => part.path),
        ["frames/a.png", "frames/b.png"],
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preflight: медиа на модели без медиа-возможностей -> unsupported_capability до сети/dry_run", async () => {
  const root = makeRoot();
  try {
    writeMediaFile(root, "frame.png", PNG_BYTES);
    const config = makeConfig(root);
    const provider = new StubProvider(() => {
      throw new Error("провайдер не должен вызываться");
    });
    const engine = makeEngine(config, provider);
    try {
      for (const model of ["ms", "gemini2"] as const) {
        for (const dry_run of [false, true]) {
          await assert.rejects(
            engine.runDecision({
              model,
              source: { type: "media", path: "frame.png" },
              rubric: RUBRIC,
              dry_run,
            }),
            (error: unknown) => {
              if (!(error instanceof EngineError)) return false;
              return (
                error.code === "unsupported_capability" &&
                error.feature === "modality:image" &&
                error.provider === "polza" &&
                error.message.includes(model) &&
                error.message.includes("polza") &&
                Array.isArray(error.supportedProviders)
              );
            },
          );
        }
      }
      assert.equal(provider.calls.length, 0);
      assert.equal(existsSync(config.dbPath), false);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preflight capability-матрица: ultra_high видео/PDF, OpenRouter поля и подсказка провайдера", async () => {
  const root = makeRoot();
  try {
    writeMediaFile(root, "frame.png", PNG_BYTES);
    writeMediaFile(root, "clip.mp4", MP4_BYTES);
    writeMediaFile(root, "doc.pdf", PDF_BYTES);
    const googleConfig = makeGoogleConfig(root);
    const googleEngine = makeEngine(googleConfig);
    const openBase = makeGoogleConfig(root);
    const openConfig: AppConfig = {
      ...openBase,
      provider: {
        ...openBase.provider,
        name: "openrouter",
        decisionsUrl: "https://example.test/api/v1/systemone",
        catalogUrl: "https://example.test/api/v1/models?output_modalities=decisions",
      },
    };
    const openEngine = makeEngine(openConfig);
    try {
      // Google ultra_high видео/PDF отклоняется preflight с пустым списком провайдеров.
      for (const [source, feature] of [
        [{ type: "media", path: "clip.mp4", resolution: "ultra_high" }, "resolution:video"],
        [{ type: "media", path: "doc.pdf", resolution: "ultra_high" }, "resolution:pdf"],
      ] as const) {
        await assert.rejects(
          googleEngine.runDecision({ source, rubric: RUBRIC, dry_run: true }),
          (error: unknown) =>
            error instanceof EngineError &&
            error.code === "unsupported_capability" &&
            error.feature === feature &&
            error.provider === "google" &&
            error.model === "gemini-decision-2" &&
            (error.supportedProviders ?? []).length === 0,
          feature,
        );
      }

      // OpenRouter: неподтверждённые поля отклоняются, подсказка — google.
      const openCases: Array<[unknown, string, string[]]> = [
        [
          { type: "media", path: "frame.png", resolution: "high" },
          "resolution:image",
          ["google"],
        ],
        [
          { type: "media", path: "clip.mp4", fps: 2 },
          "video_fps",
          ["google"],
        ],
        [
          { type: "media", path: "clip.mp4", start_offset: "0s", end_offset: "5s" },
          "video_offsets",
          ["google"],
        ],
        [
          { type: "media", path: "clip.mp4", content_layers: ["frames"] },
          "video_content_layers",
          ["google"],
        ],
        [
          { type: "media", path: "doc.pdf", page_options: { content_layers: ["page_text"] } },
          "pdf_page_options",
          ["google"],
        ],
        [
          { type: "media", parts: [{ type: "image", path: "frame.png" }] },
          "modality:image",
          [],
        ],
      ];
      // Последний кейс не подходит для OpenRouter (image поддерживается) — проверим url отдельно.
      openCases.pop();
      for (const [source, feature, supported] of openCases) {
        await assert.rejects(
          openEngine.runDecision({ source, rubric: RUBRIC, dry_run: true }),
          (error: unknown) =>
            error instanceof EngineError &&
            error.code === "unsupported_capability" &&
            error.feature === feature &&
            error.provider === "openrouter" &&
            error.model === "google/gemini-decision-2" &&
            JSON.stringify(error.supportedProviders) === JSON.stringify(supported),
          feature,
        );
      }

      // HTTPS URL на OpenRouter не подтверждён (remote_url=false), Google поддерживает.
      const urlSource = {
        type: "media",
        url: "https://93.184.216.34/frame.png",
        kind: "image",
        resolution: "low",
      };
      await assert.rejects(
        openEngine.runDecision({ source: urlSource, rubric: RUBRIC, dry_run: true }),
        (error: unknown) =>
          error instanceof EngineError &&
          error.code === "unsupported_capability" &&
          error.feature === "remote_url" &&
          JSON.stringify(error.supportedProviders) === JSON.stringify(["google"]),
      );
      const googleUrl = makeEngine(googleConfig, undefined, async () => ["93.184.216.34"]);
      try {
        const dry = await googleUrl.runDecision({
          source: urlSource,
          rubric: RUBRIC,
          dry_run: true,
        });
        assert.equal(dry.status, "dry_run");
        // Google: HTTPS URL подтверждён только для image; audio URL отклоняется.
        await assert.rejects(
          googleUrl.runDecision({
            source: {
              type: "media",
              url: "https://93.184.216.34/sound.wav",
              kind: "audio",
            },
            rubric: RUBRIC,
            dry_run: true,
          }),
          (error: unknown) =>
            error instanceof EngineError &&
            error.code === "unsupported_capability" &&
            error.feature === "remote_url:audio",
        );
      } finally {
        googleUrl.close();
      }
      // OpenRouter: mp3 не подтверждён (Step 0 только audio/wav) -> audio_mime_type.
      writeMediaFile(
        root,
        "sound.mp3",
        Buffer.from("ID3\u0004\u0000\u0000", "latin1"),
      );
      await assert.rejects(
        openEngine.runDecision({
          source: { type: "media", path: "sound.mp3" },
          rubric: RUBRIC,
          dry_run: true,
        }),
        (error: unknown) =>
          error instanceof EngineError &&
          error.code === "unsupported_capability" &&
          error.feature === "audio_mime_type" &&
          JSON.stringify(error.supportedProviders) === JSON.stringify(["google"]),
      );

      // Google mixed text + per-part image(low/ultra_high) проходит preflight/dry_run.
      const mixed = await googleEngine.runDecision({
        source: {
          type: "media",
          parts: [
            { type: "text", text: "Сравни кадры" },
            { type: "image", path: "frame.png", resolution: "low" },
            { type: "image", path: "frame.png", resolution: "ultra_high" },
          ],
        },
        rubric: RUBRIC,
        dry_run: true,
      });
      assert.equal(mixed.status, "dry_run");
      assert.equal(mixed.provider, "google");
      assert.equal(mixed.model_alias, "gemini2");
    } finally {
      openEngine.close();
      googleEngine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("живой mixed text+media: state [text, image(low), image(ultra_high)] и inspect без base64", async () => {
  const root = makeRoot();
  try {
    writeMediaFile(root, "frame.png", PNG_BYTES);
    const config = makeGoogleConfig(root);
    const provider = new StubProvider((request) => okayResponse(request), "google");
    const engine = makeEngine(config, provider);
    try {
      const result = await engine.runDecision({
        scope: "whole",
        source: {
          type: "media",
          parts: [
            { type: "text", text: "Сравни два разрешения" },
            { type: "image", path: "frame.png", resolution: "low" },
            { type: "image", path: "frame.png", resolution: "ultra_high" },
          ],
        },
        rubric: RUBRIC,
      });
      assert.equal(result.status, "completed");
      assert.equal(provider.calls.length, 1);
      const state = provider.calls[0]?.state ?? [];
      assert.equal(state.length, 3);
      assert.equal(state[0]?.type, "text");
      assert.match(joinTextParts(state), /Сравни два разрешения/);
      assert.equal(state[1]?.type, "image");
      assert.equal(state[2]?.type, "image");
      if (state[1]?.type === "image") assert.equal(state[1].resolution, "low");
      if (state[2]?.type === "image") assert.equal(state[2].resolution, "ultra_high");
      assert.equal(
        JSON.stringify(state).includes(PNG_BYTES.toString("base64")),
        false,
      );

      const inspect = await engine.queryRun({
        action: "inspect",
        run_id: result.run_id ?? "",
        item_ids: ["whole"],
      });
      assert.equal(inspect.action, "inspect");
      if (inspect.action !== "inspect") return;
      const item = inspect.result.items[0];
      assert.ok(item);
      assert.equal(item.content, null);
      assert.ok(Array.isArray(item.parts));
      assert.equal(item.parts?.length, 2);
      assert.equal(JSON.stringify(item).includes("base64"), false);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mixed media.parts: чередование text/image сохраняется в state провайдера (per_item и whole)", async () => {
  const root = makeRoot();
  try {
    writeMediaFile(root, "frame.png", PNG_BYTES);
    const config = makeGoogleConfig(root);
    const provider = new StubProvider((request) => okayResponse(request), "google");
    const engine = makeEngine(config, provider);
    try {
      const parts = [
        { type: "text", text: "Первый текст" },
        { type: "image", path: "frame.png", resolution: "low" },
        { type: "text", text: "Второй текст" },
        { type: "image", path: "frame.png", resolution: "ultra_high" },
      ];
      const perItem = await engine.runDecision({
        scope: "per_item",
        source: { type: "media", parts },
        rubric: RUBRIC,
      });
      assert.equal(perItem.status, "completed");
      assert.equal(provider.calls.length, 1);
      const perState = provider.calls[0]?.state ?? [];
      assert.deepEqual(
        perState.map((part) => part.type),
        ["text", "image", "text", "image"],
      );
      assert.equal(perState[0]?.type === "text" ? perState[0].text : null, "Первый текст");
      assert.equal(perState[2]?.type === "text" ? perState[2].text : null, "Второй текст");
      if (perState[1]?.type === "image") assert.equal(perState[1].resolution, "low");
      if (perState[3]?.type === "image") assert.equal(perState[3].resolution, "ultra_high");

      const whole = await engine.runDecision({
        scope: "whole",
        source: { type: "media", parts },
        rubric: RUBRIC,
      });
      assert.equal(whole.status, "completed");
      assert.equal(provider.calls.length, 2);
      const wholeState = provider.calls[1]?.state ?? [];
      assert.deepEqual(
        wholeState.map((part) => part.type),
        ["text", "image", "text", "image"],
      );
      assert.equal(wholeState[0]?.type === "text" ? wholeState[0].text : null, "Первый текст");
      assert.equal(wholeState[2]?.type === "text" ? wholeState[2].text : null, "Второй текст");
      assert.equal(
        JSON.stringify(wholeState).includes(PNG_BYTES.toString("base64")),
        false,
      );
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stats.provider_meta: агрегирует модальности по батчам и не выдумывает разбивку", async () => {
  const root = makeRoot();
  try {
    writeMediaFile(root, "image.png", PNG_BYTES);
    writeMediaFile(root, "sound.wav", WAV_BYTES);
    const config = makeGoogleConfig(root);
    let batchIndex = 0;
    const provider = new StubProvider((request) => {
      const index = batchIndex;
      batchIndex += 1;
      const response = okayResponse(request);
      const providerMeta = {
        provider: "google",
        cost_usd: index === 0 ? 0.001 : 0.002,
        input_tokens_by_modality:
          index === 0
            ? [
                { modality: "text", tokens: 10 },
                { modality: "image", tokens: 20 },
              ]
            : [
                { modality: "text", tokens: 15 },
                { modality: "image", tokens: 25 },
              ],
      };
      return {
        ...response,
        responseModel: "gemini-stub-2",
        usage: {
          inputTokens: 100 * (index + 1),
          outputTokens: 2,
          costUsd: index === 0 ? 0.001 : 0.002,
          providerMeta,
        },
        providerMeta,
      };
    }, "google");
    const engine = makeEngine(config, provider);
    try {
      const result = await engine.runDecision({
        source: { type: "media", paths: ["image.png", "sound.wav"] },
        rubric: RUBRIC,
      });
      assert.equal(result.status, "completed");
      assert.equal(provider.calls.length, 2);
      const meta = result.stats.provider_meta;
      assert.ok(meta !== null);
      assert.equal(meta["provider"], "google");
      assert.equal(meta["response_model"], "gemini-stub-2");
      assert.deepEqual(meta["input_tokens_by_modality"], [
        { modality: "text", tokens: 25 },
        { modality: "image", tokens: 45 },
      ]);
      assert.ok(
        typeof meta["cost_usd"] === "number" &&
          Math.abs(meta["cost_usd"] - 0.003) < 1e-12,
      );
    } finally {
      engine.close();
    }

    // OpenRouter: адаптер не отдаёт input_tokens_by_modality — ключ не выдумывается.
    const base = makeConfig(root);
    const openConfig: AppConfig = {
      ...base,
      provider: {
        ...base.provider,
        name: "openrouter",
        decisionsUrl: "https://example.test/api/v1/systemone",
        catalogUrl: "https://example.test/api/v1/models?output_modalities=decisions",
      },
      dbPath: path.join(root, "openrouter.sqlite"),
    };
    const openProvider = new StubProvider((request) => {
      const response = okayResponse(request);
      const providerMeta = {
        provider: "openrouter",
        response_id: "gen-1",
        response_model: "google/gemini-decision-2-20261215",
        upstream_provider: "Google AI Studio",
        cost_usd: 0.0001,
      };
      return {
        ...response,
        responseModel: "google/gemini-decision-2-20261215",
        usage: {
          inputTokens: 50,
          outputTokens: 1,
          costUsd: 0.0001,
          providerMeta,
        },
        providerMeta,
      };
    }, "openrouter");
    const openEngine = makeEngine(openConfig, openProvider);
    try {
      const result = await openEngine.runDecision({
        source: {
          type: "text",
          items: [{ id: "a", content: "x" }],
        },
        rubric: RUBRIC,
      });
      assert.equal(result.status, "completed");
      const meta = result.stats.provider_meta;
      assert.ok(meta !== null);
      assert.equal(meta["provider"], "openrouter");
      assert.equal(meta["response_model"], "google/gemini-decision-2-20261215");
      assert.equal("input_tokens_by_modality" in meta, false);
    } finally {
      openEngine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("queryRun inspect для медиа: parts с путями без base64, content null", async () => {
  const root = makeRoot();
  try {
    writeMediaFile(root, "frame.png", PNG_BYTES);
    const config = makeGoogleConfig(root);
    const provider = new StubProvider(
      (request) => okayResponse(request),
      "google",
    );
    const engine = makeEngine(config, provider);
    try {
      const run = await engine.runDecision({
        source: { type: "media", path: "frame.png", resolution: "low" },
        rubric: RUBRIC,
      });
      assert.ok(run.run_id);

      const inspected = await engine.queryRun({
        action: "inspect",
        run_id: run.run_id,
        item_ids: ["frame.png"],
      });
      assert.equal(inspected.action, "inspect");
      if (inspected.action !== "inspect") return;
      const result = inspected.result;

      assert.equal(result.contentTruncated, false);
      assert.deepEqual(result.missing, []);
      assert.equal(result.items.length, 1);
      const item = result.items[0];
      assert.ok(item);
      assert.equal(item.itemId, "frame.png");
      assert.equal(item.target, true);
      assert.equal(item.content, null);
      assert.ok((item.preview ?? "").startsWith("[media image/png"));
      assert.ok(Array.isArray(item.parts));
      assert.equal(item.parts?.length, 1);
      const part = item.parts?.[0];
      assert.ok(part);
      assert.equal(part.type, "image");
      if (part.type !== "image") return;
      assert.equal(part.path, "frame.png");
      assert.equal(part.mimeType, "image/png");
      assert.equal(part.bytes, PNG_BYTES.length);
      assert.equal(part.contentHash, sha256(PNG_BYTES));
      assert.equal(part.resolution, "low");

      const serialized = JSON.stringify(result);
      assert.equal(serialized.includes("base64"), false);
      assert.equal(serialized.includes(PNG_BYTES.toString("base64")), false);
      assert.equal(serialized.includes(PNG_BYTES.toString("latin1")), false);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dry_run: files сообщает о пропущенных, glob — о BASE_IGNORE, счётчики сходятся", async () => {
  const root = makeRoot();
  writeMediaFile(root, "build/build.py", Buffer.from("print('ok')"));
  writeMediaFile(root, "src/a.ts", Buffer.from("export const a = 1;"));
  writeMediaFile(root, "bin.dat", Buffer.from([0, 1, 2]));
  try {
    const config = makeConfig(root);
    const engine = makeEngine(config);
    try {
      const filesDry = await engine.runDecision({
        source: {
          type: "files",
          paths: ["build/build.py", "bin.dat", "missing.ts"],
        },
        rubric: RUBRIC,
        dry_run: true,
      });
      assert.equal(filesDry.status, "dry_run");
      assert.equal(filesDry.stats.items_total, 3);
      assert.equal(filesDry.stats.items_skipped, 2);
      assert.equal(filesDry.plan?.items_skipped, 2);
      assert.equal(filesDry.warnings.length, 2);
      assert.ok(filesDry.warnings.some((warning) => /bin\.dat/.test(warning)));
      assert.ok(filesDry.warnings.some((warning) => /missing\.ts/.test(warning)));

      const globDry = await engine.runDecision({
        source: { type: "glob", pattern: "build/**" },
        rubric: RUBRIC,
        dry_run: true,
      });
      assert.equal(globDry.status, "dry_run");
      assert.equal(globDry.stats.items_total, 0);
      assert.ok(
        globDry.warnings.some(
          (warning) => warning.includes("BASE_IGNORE") && warning.includes("build"),
        ),
      );
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("queryRun filter compact через движок возвращает плоские values", async () => {
  const root = makeRoot();
  try {
    const config = makeConfig(root);
    const provider = new StubProvider((request) => okayResponse(request));
    const engine = makeEngine(config, provider);
    try {
      const run = await engine.runDecision({
        source: {
          type: "text",
          items: [
            { id: "a", content: "function add() {}" },
            { id: "b", content: "обычный текст" },
          ],
        },
        rubric: RUBRIC,
      });
      const compact = await engine.queryRun({
        action: "filter",
        run_id: run.run_id ?? "",
        compact: true,
        questions: ["quality"],
        limit: 1,
      });
      assert.equal(compact.action, "filter");
      if (compact.action !== "filter" || !("returned" in compact.result)) return;
      assert.equal(compact.result.total, 2);
      assert.equal(compact.result.returned, 1);
      assert.deepEqual(compact.result.items[0], {
        item_id: "a",
        status: "ok",
        values: { quality: 1.5 },
      });
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
