import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import {
  createConfiguredProvider,
  createDecideServer,
  ProviderPool,
  SERVER_NAME,
  SERVER_VERSION,
} from "./mcp.js";
import { parseConfig, type AppConfig } from "../core/config.js";
import { GoogleDecisionsProvider } from "../core/providers/google.js";
import { SystemOneProvider } from "../core/providers/systemone.js";
import { DecisionEngine } from "../core/engine.js";
import type {
  CatalogModelInfo,
  DecisionProvider,
  NormalizedAnswer,
  ProviderBatchRequest,
  ProviderBatchResponse,
} from "../core/providers/types.js";
import type { QuestionDef } from "../core/schema.js";

interface ToolContent {
  type: string;
  text?: string;
}

interface ToolResponse {
  content: ToolContent[];
  isError?: boolean;
}

function textOf(result: ToolResponse): string {
  return result.content.find((part) => part.type === "text")?.text ?? "";
}

function jsonOf(result: ToolResponse): unknown {
  return JSON.parse(textOf(result));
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

const RUBRIC = {
  name: "mcp_test",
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
  return {
    type: "bool",
    status: "ok",
    prob: 0.8,
    confidence: 0.8,
    confidenceSource: "max_prob",
  };
}

function okayResponse(request: ProviderBatchRequest): ProviderBatchResponse {
  const answers: Record<string, NormalizedAnswer> = {};
  for (const [key, question] of Object.entries(request.questions)) {
    answers[key] = answerFor(question);
  }
  return {
    answers,
    rawAnswers: {},
    usage: { inputTokens: 100, outputTokens: 2, costRub: 0.001 },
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
    ) => Promise<ProviderBatchResponse> | ProviderBatchResponse = okayResponse,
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

interface Harness {
  client: Client;
  engine: DecisionEngine;
  provider: StubProvider;
  config: AppConfig;
  root: string;
  close(): Promise<void>;
}

async function startHarness(
  provider?: StubProvider,
  engineOverride?: DecisionEngine,
): Promise<Harness> {
  const root = mkdtempSync(path.join(tmpdir(), "decide-mcp-"));
  const config = makeConfig(root);
  const stub = provider ?? new StubProvider();
  const engine = engineOverride ?? new DecisionEngine({ config, provider: stub });
  const server = createDecideServer({ engine });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "decide-mcp-test", version: "0.0.0" });
  await client.connect(clientTransport);

  return {
    client,
    engine,
    provider: stub,
    config,
    root,
    async close() {
      await client.close();
      await server.close();
      engine.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("tools/list отдаёт три инструмента с описаниями и схемами", async () => {
  const harness = await startHarness();
  try {
    const listed = await harness.client.listTools();
    assert.deepEqual(
      listed.tools.map((tool) => tool.name).sort(),
      ["decide_models", "decide_query", "decide_run"],
    );

    const run = listed.tools.find((tool) => tool.name === "decide_run");
    assert.ok(run);
    assert.match(run.description ?? "", /gemini/);
    assert.match(run.description ?? "", /gemini2/);
    assert.match(run.description ?? "", /luna/);
    const runProperties = (run.inputSchema as {
      properties?: Record<string, unknown>;
    }).properties;
    for (const field of [
      "model",
      "source",
      "rubric",
      "dry_run",
      "return_top",
      "sort_by",
    ]) {
      assert.ok(runProperties?.[field], `нет поля ${field}`);
    }

    const query = listed.tools.find((tool) => tool.name === "decide_query");
    assert.ok(query);
    const queryProperties = (query.inputSchema as {
      properties?: Record<string, unknown>;
    }).properties;
    for (const field of ["run_id", "action", "where", "compare_run_id", "item_ids"]) {
      assert.ok(queryProperties?.[field], `нет поля ${field}`);
    }

    const models = listed.tools.find((tool) => tool.name === "decide_models");
    assert.ok(models);
    assert.match(models.description ?? "", /пресет/i);
  } finally {
    await harness.close();
  }
});

test("decide_run с dry_run не зовёт провайдера и не создаёт БД", async () => {
  const provider = new StubProvider(() => {
    throw new Error("dry_run не должен ходить в сеть");
  });
  const harness = await startHarness(provider);
  try {
    const response = (await harness.client.callTool({
      name: "decide_run",
      arguments: {
        source: {
          type: "text",
          items: [
            { id: "a", content: "function add(a, b) { return a + b; }" },
            { id: "b", content: "просто текст" },
          ],
        },
        rubric: RUBRIC,
        dry_run: true,
        return_top: 5,
      },
    })) as unknown as ToolResponse;

    assert.ok(!response.isError);
    const result = jsonOf(response) as {
      status: string;
      dry_run: boolean;
      run_id: string | null;
      plan?: { batches: number; estimated_tokens: number };
      stats: { items_total: number; batches_total: number };
    };
    assert.equal(result.status, "dry_run");
    assert.equal(result.dry_run, true);
    assert.equal(result.run_id, null);
    assert.equal(result.stats.items_total, 2);
    assert.equal(result.plan?.batches, 1);
    assert.ok((result.plan?.estimated_tokens ?? 0) > 0);
    assert.equal(provider.calls.length, 0);
    assert.equal(existsSync(harness.config.dbPath), false);

    // Пресет по имени файла тоже проходит через сервер.
    const preset = (await harness.client.callTool({
      name: "decide_run",
      arguments: {
        source: { type: "text", items: [{ id: "a", content: "x" }] },
        rubric: "logs_triage.json",
        dry_run: true,
      },
    })) as unknown as ToolResponse;
    assert.ok(!preset.isError);
    assert.equal((jsonOf(preset) as { status: string }).status, "dry_run");
  } finally {
    await harness.close();
  }
});

test("decide_run и все четыре режима decide_query работают через сервер", async () => {
  const harness = await startHarness(new StubProvider((request) => okayResponse(request)));
  try {
    const runResponse = (await harness.client.callTool({
      name: "decide_run",
      arguments: {
        source: {
          type: "text",
          items: [
            { id: "item_a", content: "function add(a, b) { return a + b; }" },
            { id: "item_b", content: "просто текст без кода" },
          ],
        },
        rubric: RUBRIC,
      },
    })) as unknown as ToolResponse;
    assert.ok(!runResponse.isError);
    const run = jsonOf(runResponse) as {
      run_id: string | null;
      status: string;
      stats: { items_processed: number };
    };
    assert.equal(run.status, "completed");
    assert.equal(run.stats.items_processed, 2);
    assert.ok(run.run_id);

    const filterResponse = (await harness.client.callTool({
      name: "decide_query",
      arguments: {
        run_id: run.run_id,
        action: "filter",
        where: {
          conditions: [
            { question_id: "quality", field: "score", op: ">=", value: 1 },
          ],
        },
      },
    })) as unknown as ToolResponse;
    assert.ok(!filterResponse.isError);
    const filtered = jsonOf(filterResponse) as {
      action: string;
      result: { total: number; items: Array<{ itemId: string }> };
    };
    assert.equal(filtered.action, "filter");
    assert.equal(filtered.result.total, 2);

    const aggregateResponse = (await harness.client.callTool({
      name: "decide_query",
      arguments: { run_id: run.run_id, action: "aggregate" },
    })) as unknown as ToolResponse;
    assert.ok(!aggregateResponse.isError);
    const aggregate = jsonOf(aggregateResponse) as {
      action: string;
      result: { itemsTotal: number };
    };
    assert.equal(aggregate.result.itemsTotal, 2);

    const inspectResponse = (await harness.client.callTool({
      name: "decide_query",
      arguments: {
        run_id: run.run_id,
        action: "inspect",
        item_ids: ["item_a"],
      },
    })) as unknown as ToolResponse;
    assert.ok(!inspectResponse.isError);
    const inspected = jsonOf(inspectResponse) as {
      action: string;
      result: {
        contentTruncated: boolean;
        items: Array<{ itemId: string; content: string | null; target: boolean }>;
      };
    };
    assert.equal(inspected.result.contentTruncated, false);
    assert.equal(
      inspected.result.items[0]?.content,
      "function add(a, b) { return a + b; }",
    );
    assert.equal(inspected.result.items[0]?.target, true);

    const compareResponse = (await harness.client.callTool({
      name: "decide_query",
      arguments: {
        run_id: run.run_id,
        action: "compare",
        compare_run_id: run.run_id,
      },
    })) as unknown as ToolResponse;
    assert.ok(!compareResponse.isError);
    const compared = jsonOf(compareResponse) as {
      action: string;
      result: { questions: Record<string, { agreement: number | null }> };
    };
    assert.equal(compared.result.questions["quality"]?.agreement, 1);
  } finally {
    await harness.close();
  }
});

test("decide_models отдаёт паспорт и пресеты без сети", async () => {
  const provider = new StubProvider(() => {
    throw new Error("decide_models не должен ходить в сеть");
  });
  const harness = await startHarness(provider);
  try {
    const response = (await harness.client.callTool({
      name: "decide_models",
      arguments: { refresh_catalog: false },
    })) as unknown as ToolResponse;
    assert.ok(!response.isError);
    const models = jsonOf(response) as {
      active_provider: string;
      default_model: string;
      models: Array<{ alias: string; max_score_levels: number }>;
      presets: string[];
    };
    assert.equal(models.active_provider, "polza");
    assert.equal(models.default_model, "ms");
    assert.equal(models.models.length, 5);
    assert.equal(
      models.models.find((model) => model.alias === "gemini")?.max_score_levels,
      255,
    );
    assert.ok(models.presets.includes("rubrics/logs_triage.json"));

    const refreshed = (await harness.client.callTool({
      name: "decide_models",
      arguments: { refresh_catalog: true },
    })) as unknown as ToolResponse;
    const withRefresh = jsonOf(refreshed) as { warnings?: string[] };
    assert.ok((withRefresh.warnings ?? []).length > 0);
    assert.equal(provider.calls.length, 0);
  } finally {
    await harness.close();
  }
});

test("ошибки валидации и ошибки ядра приходят как isError, сервер живёт", async () => {
  const harness = await startHarness();
  try {
    const missingRunId = (await harness.client.callTool({
      name: "decide_query",
      arguments: { action: "filter" },
    })) as unknown as ToolResponse;
    assert.equal(missingRunId.isError, true);
    assert.match(textOf(missingRunId), /run_id/i);

    const badSource = (await harness.client.callTool({
      name: "decide_run",
      arguments: {
        source: { type: "unknown-source" },
        rubric: RUBRIC,
      },
    })) as unknown as ToolResponse;
    assert.equal(badSource.isError, true);

    const invalidRubric = (await harness.client.callTool({
      name: "decide_run",
      arguments: {
        source: { type: "text", items: [{ id: "a", content: "x" }] },
        rubric: { questions: {} },
      },
    })) as unknown as ToolResponse;
    assert.equal(invalidRubric.isError, true);
    const rubricError = jsonOf(invalidRubric) as { error: { code: string } };
    assert.equal(rubricError.error.code, "invalid_rubric");

    const outside = (await harness.client.callTool({
      name: "decide_run",
      arguments: {
        source: { type: "file", path: "../secret.txt" },
        rubric: RUBRIC,
      },
    })) as unknown as ToolResponse;
    assert.equal(outside.isError, true);
    const pathError = jsonOf(outside) as { error: { code: string } };
    assert.equal(pathError.error.code, "path_outside_root");

    const unknownRun = (await harness.client.callTool({
      name: "decide_query",
      arguments: { run_id: "run_missing", action: "aggregate" },
    })) as unknown as ToolResponse;
    assert.equal(unknownRun.isError, true);
    const runError = jsonOf(unknownRun) as { error: { code: string } };
    assert.equal(runError.error.code, "run_not_found");

    // После всех ошибок сервер продолжает отвечать.
    const listed = await harness.client.listTools();
    assert.equal(listed.tools.length, 3);
  } finally {
    await harness.close();
  }
});

test("неизвестное исключение — internal_error в ответе и строка в stderr", async () => {
  const failingEngine = {
    runDecision: async () => {
      throw new Error("boom");
    },
    queryRun: async () => {
      throw new Error("boom");
    },
    listModels: () => {
      throw new Error("boom");
    },
    close: () => {},
  } as unknown as DecisionEngine;
  const harness = await startHarness(undefined, failingEngine);
  const original = console.error;
  const logged: string[] = [];
  console.error = (...parts: unknown[]) => {
    logged.push(parts.map((part) => String(part)).join(" "));
  };
  try {
    const response = (await harness.client.callTool({
      name: "decide_models",
      arguments: { refresh_catalog: false },
    })) as unknown as ToolResponse;

    assert.equal(response.isError, true);
    const error = jsonOf(response) as { error: { code: string } };
    assert.equal(error.error.code, "internal_error");
    assert.equal(logged.length, 1);
    assert.match(logged[0] ?? "", /internal_error: boom/);
    assert.equal((logged[0] ?? "").includes("stub-key"), false);
  } finally {
    console.error = original;
    await harness.close();
  }
});

test("aggregate/compare отклоняют неприменимые фильтровые параметры", async () => {
  const harness = await startHarness(new StubProvider());
  try {
    const cases = [
      {
        run_id: "run_x",
        action: "aggregate",
        where: {
          conditions: [{ question_id: "q", field: "score", op: ">=", value: 1 }],
        },
      },
      { run_id: "run_x", action: "compare", compare_run_id: "run_y", limit: 5 },
      {
        run_id: "run_x",
        action: "compare",
        compare_run_id: "run_y",
        sort_by: { question_id: "q", field: "score" },
      },
      { run_id: "run_x", action: "aggregate", offset: 0 },
    ];

    for (const args of cases) {
      const response = (await harness.client.callTool({
        name: "decide_query",
        arguments: args,
      })) as unknown as ToolResponse;
      assert.equal(response.isError, true, JSON.stringify(args));
      const error = jsonOf(response) as {
        error: { code: string; message: string };
      };
      assert.equal(error.error.code, "invalid_request");
      assert.match(error.error.message, /не применяются/);
    }
  } finally {
    await harness.close();
  }
});

test("лимиты контракта отсекаются схемой", async () => {
  const harness = await startHarness(new StubProvider());
  try {
    const runArguments = {
      source: { type: "text", items: [{ id: "a", content: "x" }] },
      rubric: RUBRIC,
    };
    const cases = [
      { name: "decide_run", arguments: { ...runArguments, return_top: 51 } },
      {
        name: "decide_query",
        arguments: {
          run_id: "run_x",
          action: "inspect",
          item_ids: Array.from({ length: 21 }, (_unused, index) => `i${index}`),
        },
      },
      {
        name: "decide_query",
        arguments: {
          run_id: "run_x",
          action: "inspect",
          item_ids: ["i1"],
          context_window: 11,
        },
      },
      {
        name: "decide_query",
        arguments: { run_id: "run_x", action: "filter", limit: 201 },
      },
    ];

    for (const entry of cases) {
      const response = (await harness.client.callTool(entry)) as unknown as ToolResponse;
      assert.equal(response.isError, true, `${entry.name}: ${JSON.stringify(entry.arguments)}`);
    }
  } finally {
    await harness.close();
  }
});

test("sort_by маппится в questionId, compare сравнивает разные прогоны", async () => {
  let highItem = "item_bad";
  const provider = new StubProvider((request) => {
    const answers: Record<string, NormalizedAnswer> = {};
    for (const key of Object.keys(request.questions)) {
      const score = key.startsWith(highItem) ? 2.5 : 0.5;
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
      usage: { inputTokens: 20, outputTokens: 1, costRub: 0.0002 },
      latencyMs: 1,
      responseModel: "stub-1.0",
    };
  });
  const qualityRubric = {
    questions: {
      quality: {
        type: "score",
        instructions: "Насколько фрагмент понятен?",
        levels: ["плохо", "хорошо"],
      },
    },
  };
  const source = {
    type: "text",
    items: [
      { id: "item_good", content: "понятный фрагмент" },
      { id: "item_bad", content: "запутанный фрагмент" },
    ],
  };
  const harness = await startHarness(provider);
  try {
    const runWithSort = async (order: "asc" | "desc") =>
      (await harness.client.callTool({
        name: "decide_run",
        arguments: {
          source,
          rubric: qualityRubric,
          sort_by: { question_id: "quality", field: "score", order },
        },
      })) as unknown as ToolResponse;

    const descRun = jsonOf(await runWithSort("desc")) as {
      run_id: string;
      top_items: Array<{ item_id: string }>;
    };
    assert.equal(descRun.top_items[0]?.item_id, "item_bad");

    const ascRun = jsonOf(await runWithSort("asc")) as {
      top_items: Array<{ item_id: string }>;
    };
    assert.equal(ascRun.top_items[0]?.item_id, "item_good");

    const queryWithSort = async (order: "asc" | "desc") =>
      (await harness.client.callTool({
        name: "decide_query",
        arguments: {
          run_id: descRun.run_id,
          action: "filter",
          sort_by: { question_id: "quality", field: "score", order },
        },
      })) as unknown as ToolResponse;

    const descFilter = jsonOf(await queryWithSort("desc")) as {
      result: { items: Array<{ itemId: string }> };
    };
    assert.equal(descFilter.result.items[0]?.itemId, "item_bad");

    const ascFilter = jsonOf(await queryWithSort("asc")) as {
      result: { items: Array<{ itemId: string }> };
    };
    assert.equal(ascFilter.result.items[0]?.itemId, "item_good");

    // Второй прогон с инвертированными оценками — compare не self-compare.
    highItem = "item_good";
    const second = jsonOf(
      (await harness.client.callTool({
        name: "decide_run",
        arguments: { source, rubric: qualityRubric },
      })) as unknown as ToolResponse,
    ) as { run_id: string };

    const compare = jsonOf(
      (await harness.client.callTool({
        name: "decide_query",
        arguments: {
          run_id: descRun.run_id,
          action: "compare",
          compare_run_id: second.run_id,
        },
      })) as unknown as ToolResponse,
    ) as {
      result: {
        commonQuestions: number;
        questions: Record<
          string,
          { meanAbsDiff: number | null; contrasts: Array<{ item_id?: string }> }
        >;
      };
    };

    assert.equal(compare.result.commonQuestions, 1);
    assert.equal(compare.result.questions["quality"]?.meanAbsDiff, 2);
    assert.equal(compare.result.questions["quality"]?.contrasts.length, 2);
  } finally {
    await harness.close();
  }
});

class LineReader {
  readonly lines: string[] = [];
  private buffer = "";
  private readonly waiters: Array<{
    predicate: (line: string) => boolean;
    resolve: (line: string) => void;
  }> = [];

  constructor(stream: NodeJS.ReadableStream) {
    stream.on("data", (chunk: Buffer) => this.push(chunk.toString("utf8")));
  }

  private push(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line.length > 0) {
        this.lines.push(line);
        const waiterIndex = this.waiters.findIndex((waiter) =>
          waiter.predicate(line),
        );
        if (waiterIndex >= 0) {
          const [waiter] = this.waiters.splice(waiterIndex, 1);
          waiter?.resolve(line);
        }
      }
      index = this.buffer.indexOf("\n");
    }
  }

  waitFor(predicate: (line: string) => boolean, timeoutMs = 10_000): Promise<string> {
    const existing = this.lines.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.resolve === resolve);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("Таймаут ожидания JSON-RPC ответа от сервера"));
      }, timeoutMs);
      this.waiters.push({
        predicate,
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
      });
    });
  }
}

function jsonRpcId(line: string): number | null {
  try {
    const parsed = JSON.parse(line) as { id?: unknown };
    return typeof parsed.id === "number" ? parsed.id : null;
  } catch {
    return null;
  }
}

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("0000000d49484452", "hex"),
  Buffer.alloc(16, 0),
]);

test("createConfiguredProvider выбирает адаптер под активный шлюз", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "decide-mcp-provider-"));
  const originalLog = console.log;
  const originalError = console.error;
  const logs: string[] = [];
  console.log = (...parts: unknown[]) => {
    logs.push(parts.map((part) => String(part)).join(" "));
  };
  console.error = (...parts: unknown[]) => {
    logs.push(parts.map((part) => String(part)).join(" "));
  };
  try {
    const base = makeConfig(root);
    const googleConfig: AppConfig = {
      ...base,
      provider: {
        ...base.provider,
        name: "google",
        apiKey: "google-stub-key",
        baseUrl: "https://example.test",
        decisionsUrl: "https://example.test/v1beta/decisions",
        catalogUrl: "https://example.test/v1beta/models",
      },
      defaultModel: "gemini2",
    };
    const googleProvider = createConfiguredProvider(googleConfig);
    assert.ok(googleProvider instanceof GoogleDecisionsProvider);
    assert.equal(googleProvider.name, "google");
    assert.deepEqual(await googleProvider.fetchCatalog(), []);

    const polzaProvider = createConfiguredProvider(base);
    assert.ok(polzaProvider instanceof SystemOneProvider);
    assert.equal(polzaProvider.name, "polza");

    const openrouterConfig: AppConfig = {
      ...base,
      provider: {
        ...base.provider,
        name: "openrouter",
        apiKey: "openrouter-stub-key",
        decisionsUrl: "https://openrouter.test/api/v1/systemone",
        catalogUrl:
          "https://openrouter.test/api/v1/models?output_modalities=decisions",
      },
    };
    const openrouterProvider = createConfiguredProvider(openrouterConfig);
    assert.ok(openrouterProvider instanceof SystemOneProvider);
    assert.equal(openrouterProvider.name, "openrouter");

    assert.equal(logs.length, 0);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    rmSync(root, { recursive: true, force: true });
  }
});

test("google dry_run с медиа-источником работает через MCP-сервер", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "decide-mcp-google-media-"));
  writeFileSync(path.join(root, "frame.png"), PNG_BYTES);
  const base = makeConfig(root);
  const config: AppConfig = {
    ...base,
    provider: {
      ...base.provider,
      name: "google",
      apiKey: "google-stub-key",
      baseUrl: "https://example.test",
      decisionsUrl: "https://example.test/v1beta/decisions",
      catalogUrl: "https://example.test/v1beta/models",
    },
    defaultModel: "gemini2",
  };
  const provider = new StubProvider(() => {
    throw new Error("dry_run не должен ходить в сеть");
  });
  const engine = new DecisionEngine({ config, provider });
  const server = createDecideServer({ engine });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "decide-mcp-test", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    const response = (await client.callTool({
      name: "decide_run",
      arguments: {
        source: { type: "media", path: "frame.png", resolution: "low" },
        rubric: RUBRIC,
        dry_run: true,
      },
    })) as unknown as ToolResponse;
    assert.ok(!response.isError);
    const result = jsonOf(response) as {
      status: string;
      provider: string;
      model_alias: string;
      model_id: string;
      dry_run: boolean;
      stats: { items_total: number; items_processed: number };
      plan?: { batches: number };
    };
    assert.equal(result.status, "dry_run");
    assert.equal(result.dry_run, true);
    assert.equal(result.provider, "google");
    assert.equal(result.model_alias, "gemini2");
    assert.equal(result.model_id, "gemini-decision-2");
    assert.equal(result.stats.items_total, 1);
    assert.equal(result.stats.items_processed, 0);
    assert.equal(result.plan?.batches, 1);
    assert.equal(provider.calls.length, 0);
  } finally {
    await client.close();
    await server.close();
    engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("stdio-сервер пишет в stdout только кадры JSON-RPC", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "decide-mcp-stdio-"));
  const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
  const entry = path.join(projectRoot, "dist", "servers", "mcp.js");
  assert.equal(existsSync(entry), true, "сначала нужен npm run build");

  // Рабочий .env не читаем: подсовываем несуществующий DECIDE_ENV_FILE.
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/(POLZA|OPENROUTER|API_KEY|TOKEN|SECRET)/i.test(key)) continue;
    env[key] = value;
  }
  env["DECIDE_ENV_FILE"] = path.join(root, "missing.env");
  env["DECIDE_PROVIDER"] = "polza";
  env["POLZA_API_KEY"] = "stub-key";
  env["DECIDE_MODEL"] = "ms";
  env["DECIDE_DEFAULT_MODEL"] = "ms";
  env["DECIDE_DB_PATH"] = path.join(root, "runs.sqlite");
  env["DECIDE_ALLOWED_ROOT"] = root;
  env["DECIDE_MAX_CONCURRENCY"] = "1";

  const child = spawn(process.execPath, [entry], {
    cwd: projectRoot,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const reader = new LineReader(child.stdout);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const exited = new Promise<number | null | "timeout">((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve("timeout");
    }, 5_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  try {
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "stdout-probe", version: "1.0.0" },
        },
      })}\n`,
    );
    const initLine = await reader.waitFor((line) => jsonRpcId(line) === 1);
    const init = JSON.parse(initLine) as {
      result?: { serverInfo?: { name?: string; version?: string } };
    };
    assert.equal(init.result?.serverInfo?.name, SERVER_NAME);
    assert.equal(init.result?.serverInfo?.version, SERVER_VERSION);

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`,
    );
    const listLine = await reader.waitFor((line) => jsonRpcId(line) === 2);
    const list = JSON.parse(listLine) as {
      result?: { tools?: Array<{ name: string }> };
    };
    assert.deepEqual(
      (list.result?.tools ?? []).map((tool) => tool.name).sort(),
      ["decide_models", "decide_query", "decide_run"],
    );

    // Реальный вызов инструмента через stdio: каталог моделей без сети.
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "decide_models",
          arguments: { refresh_catalog: false },
        },
      })}
`,
    );
    const modelsLine = await reader.waitFor((line) => jsonRpcId(line) === 3);
    const modelsResponse = JSON.parse(modelsLine) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    assert.ok(!modelsResponse.result?.isError);
    const models = JSON.parse(
      modelsResponse.result?.content?.[0]?.text ?? "{}",
    ) as { models?: unknown[]; presets?: string[] };
    assert.equal(models.models?.length, 5);
    assert.ok((models.presets ?? []).includes("rubrics/logs_triage.json"));

    // И dry_run через stdio: план без сети и без записи.
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "decide_run",
          arguments: {
            source: { type: "text", items: [{ id: "a", content: "x" }] },
            rubric: {
              questions: {
                quality: {
                  type: "score",
                  instructions: "Насколько понятно?",
                  levels: ["плохо", "хорошо"],
                },
              },
            },
            dry_run: true,
          },
        },
      })}
`,
    );
    const runLine = await reader.waitFor((line) => jsonRpcId(line) === 4);
    const runResponse = JSON.parse(runLine) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    assert.ok(!runResponse.result?.isError);
    const dryRun = JSON.parse(runResponse.result?.content?.[0]?.text ?? "{}") as {
      status?: string;
      plan?: { batches?: number };
    };
    assert.equal(dryRun.status, "dry_run");
    assert.equal(dryRun.plan?.batches, 1);

    child.stdin.end();
    const exitCode = await exited;
    if (exitCode === "timeout") {
      assert.fail("stdio-сервер не завершился после закрытия stdin");
    }
    assert.equal(exitCode, 0);

    // Главный инвариант: в stdout нет ни одной строки, кроме JSON-RPC кадров.
    assert.ok(reader.lines.length >= 2);
    for (const line of reader.lines) {
      const parsed = JSON.parse(line) as {
        jsonrpc?: string;
        result?: unknown;
        error?: unknown;
      };
      assert.equal(parsed.jsonrpc, "2.0", `посторонняя строка в stdout: ${line}`);
      assert.ok(parsed.result !== undefined || parsed.error !== undefined);
    }

    assert.match(stderr, /decide-mcp: stdio готов/);
    assert.equal(stderr.includes("stub-key"), false);
  } finally {
    if (child.exitCode === null) child.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

test("MCP ProviderPool переключает polza/google в одной сессии и показывает все модели", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "decide-mcp-pool-"));
  const config = parseConfig({
    DECIDE_PROVIDER: "polza",
    POLZA_API_KEY: "polza-stub-key",
    GEMINI_API_KEY: "google-stub-key",
    DECIDE_DEFAULT_MODEL: "ms",
    DECIDE_DB_PATH: path.join(root, "runs.sqlite"),
    DECIDE_ALLOWED_ROOT: root,
  });
  const polza = new StubProvider((request) => okayResponse(request), "polza");
  const google = new StubProvider((request) => okayResponse(request), "google");
  const created: string[] = [];
  const pool = new ProviderPool(config, (providerConfig) => {
    created.push(providerConfig.provider.name);
    return providerConfig.provider.name === "google" ? google : polza;
  });
  const engine = new DecisionEngine({
    config,
    resolveProvider: (provider) => pool.get(provider),
  });
  const server = createDecideServer({ engine });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "decide-mcp-pool-test", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    const modelsResponse = (await client.callTool({
      name: "decide_models",
      arguments: { refresh_catalog: false },
    })) as unknown as ToolResponse;
    assert.ok(!modelsResponse.isError);
    const models = jsonOf(modelsResponse) as {
      active_provider: string;
      configured_providers: string[];
      models: Array<{ provider: string; alias: string; supports_media: boolean }>;
    };
    assert.equal(models.active_provider, "polza");
    assert.deepEqual(models.configured_providers, ["polza", "google"]);
    assert.equal(pool.size, 0);
    assert.deepEqual(created, []);
    assert.equal(models.models.length, 6);
    assert.equal(
      models.models.find((model) => model.provider === "google" && model.alias === "gemini2")
        ?.supports_media,
      true,
    );
    assert.equal(
      models.models.find((model) => model.provider === "polza" && model.alias === "gemini2")
        ?.supports_media,
      false,
    );

    const source = { type: "text", items: [{ id: "a", content: "x" }] };
    const googleRun = (await client.callTool({
      name: "decide_run",
      arguments: { model: "gemini2", provider: "google", source, rubric: RUBRIC },
    })) as unknown as ToolResponse;
    assert.ok(!googleRun.isError);
    const googleResult = jsonOf(googleRun) as {
      provider: string;
      model_alias: string;
      model_id: string;
      status: string;
    };
    assert.equal(googleResult.provider, "google");
    assert.equal(googleResult.model_alias, "gemini2");
    assert.equal(googleResult.model_id, "gemini-decision-2");
    assert.equal(googleResult.status, "completed");
    assert.equal(google.calls.length, 1);
    assert.equal(polza.calls.length, 0);
    assert.equal(pool.size, 1);
    assert.deepEqual(created, ["google"]);

    const polzaRun = (await client.callTool({
      name: "decide_run",
      arguments: { model: "ms", provider: "polza", source, rubric: RUBRIC },
    })) as unknown as ToolResponse;
    assert.ok(!polzaRun.isError);
    assert.equal((jsonOf(polzaRun) as { provider: string }).provider, "polza");
    assert.equal(polza.calls.length, 1);
    assert.equal(pool.size, 2);
    assert.deepEqual(created, ["google", "polza"]);

    // Повторный вызов google берёт адаптер из кэша и не создаёт новый.
    const googleAgain = (await client.callTool({
      name: "decide_run",
      arguments: { model: "gemini2", provider: "google", source, rubric: RUBRIC },
    })) as unknown as ToolResponse;
    assert.ok(!googleAgain.isError);
    assert.equal(google.calls.length, 2);
    assert.equal(pool.size, 2);
    assert.deepEqual(created, ["google", "polza"]);
  } finally {
    await client.close();
    await server.close();
    engine.close();
    pool.clear();
    rmSync(root, { recursive: true, force: true });
  }
});

test("MCP ProviderPool: нет ключа — явная ошибка с env-переменной; provider_mismatch только для неподдерживаемой модели", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "decide-mcp-pool-errors-"));
  const config = parseConfig({
    DECIDE_PROVIDER: "polza",
    POLZA_API_KEY: "polza-stub-key",
    DECIDE_DEFAULT_MODEL: "ms",
    DECIDE_DB_PATH: path.join(root, "runs.sqlite"),
    DECIDE_ALLOWED_ROOT: root,
  });
  const created: string[] = [];
  const pool = new ProviderPool(config, (providerConfig) => {
    created.push(providerConfig.provider.name);
    return new StubProvider((request) => okayResponse(request), providerConfig.provider.name);
  });
  const engine = new DecisionEngine({
    config,
    resolveProvider: (provider) => pool.get(provider),
  });
  const server = createDecideServer({ engine });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "decide-mcp-pool-errors-test", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    const source = { type: "text", items: [{ id: "a", content: "x" }] };
    const missingKey = (await client.callTool({
      name: "decide_run",
      arguments: { model: "gemini2", provider: "google", source, rubric: RUBRIC, dry_run: false },
    })) as unknown as ToolResponse;
    assert.equal(missingKey.isError, true);
    const missingError = jsonOf(missingKey) as {
      error: { code: string; message: string };
    };
    assert.equal(missingError.error.code, "provider_not_configured");
    assert.match(missingError.error.message, /GEMINI_API_KEY/);
    assert.equal(missingError.error.message.includes("google-stub-key"), false);
    assert.equal(pool.size, 0);
    assert.deepEqual(created, []);

    // Гугл настроен, но модель ms у него отсутствует — настоящий provider_mismatch.
    config.providers = {
      ...config.providers,
      google: {
        name: "google",
        apiKey: "google-stub-key",
        baseUrl: "https://example.test",
        decisionsUrl: "https://example.test/v1beta/decisions",
        catalogUrl: "https://example.test/v1beta/models",
      },
    };
    const mismatch = (await client.callTool({
      name: "decide_run",
      arguments: { model: "ms", provider: "google", source, rubric: RUBRIC },
    })) as unknown as ToolResponse;
    assert.equal(mismatch.isError, true);
    const mismatchError = jsonOf(mismatch) as { error: { code: string; message: string } };
    assert.equal(mismatchError.error.code, "provider_mismatch");
    assert.match(mismatchError.error.message, /ms.*google/);
    assert.equal(pool.size, 0);
    assert.deepEqual(created, []);
  } finally {
    await client.close();
    await server.close();
    engine.close();
    pool.clear();
    rmSync(root, { recursive: true, force: true });
  }

  // Без provider: если модель не поддерживается дефолтным шлюзом и её
  // поддерживает ровно один другой настроенный шлюз — строгая подсказка.
  const hintRoot = mkdtempSync(path.join(tmpdir(), "decide-mcp-pool-hint-"));
  const hintConfig = parseConfig({
    DECIDE_PROVIDER: "google",
    GEMINI_API_KEY: "google-stub-key",
    POLZA_API_KEY: "polza-stub-key",
    DECIDE_DEFAULT_MODEL: "gemini2",
    DECIDE_DB_PATH: path.join(hintRoot, "runs.sqlite"),
    DECIDE_ALLOWED_ROOT: hintRoot,
  });
  const hintPool = new ProviderPool(hintConfig, (providerConfig) =>
    new StubProvider((request) => okayResponse(request), providerConfig.provider.name),
  );
  const hintEngine = new DecisionEngine({
    config: hintConfig,
    resolveProvider: (provider) => hintPool.get(provider),
  });
  const hintServer = createDecideServer({ engine: hintEngine });
  const [hintClientTransport, hintServerTransport] = InMemoryTransport.createLinkedPair();
  await hintServer.connect(hintServerTransport);
  const hintClient = new Client({ name: "decide-mcp-pool-hint-test", version: "0.0.0" });
  await hintClient.connect(hintClientTransport);
  try {
    const response = (await hintClient.callTool({
      name: "decide_run",
      arguments: {
        model: "ms",
        source: { type: "text", items: [{ id: "a", content: "x" }] },
        rubric: RUBRIC,
      },
    })) as unknown as ToolResponse;
    assert.equal(response.isError, true);
    const error = jsonOf(response) as { error: { code: string; message: string } };
    assert.equal(error.error.code, "provider_mismatch");
    assert.match(error.error.message, /provider: "polza"/);
    assert.match(error.error.message, /POLZA_API_KEY/);
    assert.equal(hintPool.size, 0);
  } finally {
    await hintClient.close();
    await hintServer.close();
    hintEngine.close();
    hintPool.clear();
    rmSync(hintRoot, { recursive: true, force: true });
  }
});

test("decide_query filter compact через MCP: total, returned, item_id/status/values и questions", async () => {
  const harness = await startHarness(new StubProvider((request) => okayResponse(request)));
  try {
    const runResponse = (await harness.client.callTool({
      name: "decide_run",
      arguments: {
        source: {
          type: "text",
          items: [
            { id: "item_a", content: "function add() {}" },
            { id: "item_b", content: "обычный текст" },
          ],
        },
        rubric: RUBRIC,
      },
    })) as unknown as ToolResponse;
    assert.ok(!runResponse.isError);
    const run = jsonOf(runResponse) as { run_id: string };

    const compactResponse = (await harness.client.callTool({
      name: "decide_query",
      arguments: {
        run_id: run.run_id,
        action: "filter",
        compact: true,
        questions: ["quality"],
        limit: 1,
        sort_by: { question_id: "quality", field: "score", order: "desc" },
      },
    })) as unknown as ToolResponse;
    assert.ok(!compactResponse.isError);
    const compact = jsonOf(compactResponse) as {
      action: string;
      result: {
        total: number;
        returned: number;
        items: Array<Record<string, unknown>>;
      };
    };
    assert.equal(compact.action, "filter");
    assert.equal(compact.result.total, 2);
    assert.equal(compact.result.returned, 1);
    assert.deepEqual(Object.keys(compact.result.items[0] ?? {}).sort(), [
      "item_id",
      "status",
      "values",
    ]);
    assert.deepEqual(compact.result.items[0], {
      item_id: "item_a",
      status: "ok",
      values: { quality: 1.5 },
    });

    const rejected = (await harness.client.callTool({
      name: "decide_query",
      arguments: {
        run_id: run.run_id,
        action: "aggregate",
        compact: true,
        questions: ["quality"],
      },
    })) as unknown as ToolResponse;
    assert.equal(rejected.isError, true);
    const rejectedError = jsonOf(rejected) as { error: { code: string } };
    assert.equal(rejectedError.error.code, "invalid_request");
  } finally {
    await harness.close();
  }
});


test("MCP decide_models: дефолт google/gemini-decision-2, статусы провайдеров и capability-матрица", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "decide-mcp-models-"));
  const config = parseConfig({
    GEMINI_API_KEY: "gem-stub-key",
    DECIDE_DB_PATH: path.join(root, "runs.sqlite"),
    DECIDE_ALLOWED_ROOT: root,
  });
  assert.equal(config.provider.name, "google");
  assert.equal(config.defaultModel, "gemini2");
  const provider = new StubProvider(okayResponse, "google");
  const engine = new DecisionEngine({ config, provider });
  const server = createDecideServer({ engine });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "decide-mcp-models-test", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    const response = (await client.callTool({
      name: "decide_models",
      arguments: {},
    })) as unknown as ToolResponse;
    assert.ok(!response.isError);
    const models = jsonOf(response) as {
      active_provider: string;
      default_provider: string;
      default_model: string;
      default_model_id: string;
      builtin_default: { provider: string; model: string; model_id: string };
      configured_providers: string[];
      providers: Array<{ provider: string; configured: boolean; env_key: string; is_default: boolean }>;
      capability_matrix: Record<string, Record<string, { modalities: string[]; features: Record<string, boolean> }>>;
      models: Array<{ provider: string; alias: string; capabilities: { modalities: string[] } }>;
    };
    assert.equal(models.active_provider, "google");
    assert.equal(models.default_provider, "google");
    assert.equal(models.default_model, "gemini2");
    assert.equal(models.default_model_id, "gemini-decision-2");
    assert.deepEqual(models.builtin_default, {
      provider: "google",
      model: "gemini2",
      model_id: "gemini-decision-2",
    });
    assert.deepEqual(models.configured_providers, ["google"]);
    assert.equal(models.providers.find((p) => p.provider === "google")?.configured, true);
    assert.equal(models.providers.find((p) => p.provider === "openrouter")?.configured, false);
    assert.equal(models.providers.find((p) => p.provider === "polza")?.env_key, "POLZA_API_KEY");
    assert.deepEqual(
      models.capability_matrix["google"]?.["gemini-decision-2"]?.modalities,
      ["text", "image", "audio", "video", "pdf"],
    );
    assert.equal(
      models.capability_matrix["openrouter"]?.["google/gemini-decision-2"]?.features?.["video_offsets"],
      false,
    );
    assert.equal(models.models[0]?.capabilities.modalities.includes("pdf"), true);

    // model принимает provider model ID и резолвится в alias gemini2.
    const dry = (await client.callTool({
      name: "decide_run",
      arguments: {
        model: "gemini-decision-2",
        source: { type: "text", items: [{ id: "a", content: "x" }] },
        rubric: RUBRIC,
        dry_run: true,
      },
    })) as unknown as ToolResponse;
    assert.ok(!dry.isError);
    const dryResult = jsonOf(dry) as { model_alias: string; model_id: string };
    assert.equal(dryResult.model_alias, "gemini2");
    assert.equal(dryResult.model_id, "gemini-decision-2");
  } finally {
    await client.close();
    await server.close();
    engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("MCP mixed dry_run/live, structured unsupported_capability и inspect metadata без base64", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "decide-mcp-mixed-"));
  writeFileSync(path.join(root, "frame.png"), PNG_BYTES);
  const mp4 = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x20]),
    Buffer.from("ftypisom", "latin1"),
    Buffer.from([0x00, 0x00, 0x02, 0x00]),
    Buffer.from("isomiso2avc1mp41", "latin1"),
    Buffer.alloc(16, 0),
  ]);
  writeFileSync(path.join(root, "clip.mp4"), mp4);
  const base = makeConfig(root);
  const config: AppConfig = {
    ...base,
    provider: {
      ...base.provider,
      name: "google",
      apiKey: "google-stub-key",
      decisionsUrl: "https://example.test/v1beta/decisions",
      catalogUrl: "https://example.test/v1beta/models",
    },
    defaultModel: "gemini2",
  };
  const provider = new StubProvider(okayResponse, "google");
  const engine = new DecisionEngine({ config, provider });
  const server = createDecideServer({ engine });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "decide-mcp-mixed-test", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    const unsupported = (await client.callTool({
      name: "decide_run",
      arguments: {
        source: { type: "media", path: "clip.mp4", resolution: "ultra_high" },
        rubric: RUBRIC,
        dry_run: true,
      },
    })) as unknown as ToolResponse;
    assert.equal(unsupported.isError, true);
    const error = jsonOf(unsupported) as {
      error: {
        code: string;
        feature: string;
        provider: string;
        model: string;
        model_alias: string;
        supported_providers: string[];
      };
    };
    assert.equal(error.error.code, "unsupported_capability");
    assert.equal(error.error.feature, "resolution:video");
    assert.equal(error.error.provider, "google");
    assert.equal(error.error.model, "gemini-decision-2");
    assert.equal(error.error.model_alias, "gemini2");
    assert.deepEqual(error.error.supported_providers, []);

    const live = (await client.callTool({
      name: "decide_run",
      arguments: {
        scope: "whole",
        source: {
          type: "media",
          parts: [
            { type: "text", text: "Сравни кадры" },
            { type: "image", path: "frame.png", resolution: "low" },
            { type: "image", path: "frame.png", resolution: "ultra_high" },
          ],
        },
        rubric: RUBRIC,
      },
    })) as unknown as ToolResponse;
    assert.ok(!live.isError);
    const result = jsonOf(live) as { run_id: string; provider: string; model_id: string };
    assert.equal(result.provider, "google");
    assert.equal(result.model_id, "gemini-decision-2");
    assert.equal(provider.calls.length, 1);
    const state = provider.calls[0]?.state ?? [];
    assert.equal(state.length, 3);
    assert.equal(state[0]?.type, "text");
    assert.equal(JSON.stringify(state).includes(PNG_BYTES.toString("base64")), false);

    const inspect = (await client.callTool({
      name: "decide_query",
      arguments: { run_id: result.run_id, action: "inspect", item_ids: ["whole"] },
    })) as unknown as ToolResponse;
    assert.ok(!inspect.isError);
    const inspected = jsonOf(inspect) as {
      result: { items: Array<{ content: string | null; parts?: Array<Record<string, unknown>> }> };
    };
    const item = inspected.result.items[0];
    assert.equal(item?.content, null);
    assert.equal(item?.parts?.length, 2);
    assert.equal(item?.parts?.[0]?.["resolution"], "low");
    assert.equal(item?.parts?.[1]?.["resolution"], "ultra_high");
    assert.equal(JSON.stringify(item).includes("base64"), false);
  } finally {
    await client.close();
    await server.close();
    engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});
