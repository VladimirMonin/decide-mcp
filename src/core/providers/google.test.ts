import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AudioPart,
  ImagePart,
  PdfPart,
  VideoPart,
} from "../media.js";
import { SchemaError, type QuestionDef } from "../schema.js";
import {
  DEFAULT_GOOGLE_BASE_URL,
  GoogleDecisionsProvider,
  classifyGoogleHttpError,
  type GoogleDecisionsProviderOptions,
} from "./google.js";
import { ProviderError } from "./types.js";

const BASE = "https://example.test";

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
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n" +
    "3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n" +
    "4 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n%%EOF\n",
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

function tempRoot(): string {
  return mkdtempSync(path.join(tmpdir(), "decide-google-"));
}

interface StubCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  rawBody: string | Uint8Array | null;
}

interface StubReply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

type StubHandler = (call: StubCall, index: number) => StubReply | Promise<StubReply>;

function normalizeHeaders(init: RequestInit | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  const raw = init?.headers;
  if (raw === undefined) return headers;
  if (raw instanceof Headers) {
    raw.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    return headers;
  }
  if (Array.isArray(raw)) {
    for (const [key, value] of raw) headers[key.toLowerCase()] = value;
    return headers;
  }
  for (const [key, value] of Object.entries(raw)) {
    headers[key.toLowerCase()] = String(value);
  }
  return headers;
}

function stubFetch(handler: StubHandler): {
  fetchImpl: typeof fetch;
  calls: StubCall[];
} {
  const calls: StubCall[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const raw = init?.body;
    let body: unknown = null;
    if (typeof raw === "string") {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    } else if (raw !== undefined && raw !== null) {
      body = raw;
    }
    const call: StubCall = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: normalizeHeaders(init),
      body,
      rawBody:
        typeof raw === "string"
          ? raw
          : raw instanceof Uint8Array
            ? raw
            : null,
    };
    calls.push(call);
    const reply = await handler(call, calls.length - 1);
    const text =
      reply.body === undefined
        ? ""
        : typeof reply.body === "string"
          ? reply.body
          : JSON.stringify(reply.body);
    return new Response(text, {
      status: reply.status ?? 200,
      headers: reply.headers,
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function createProvider(
  overrides: Partial<GoogleDecisionsProviderOptions> = {},
): GoogleDecisionsProvider {
  return new GoogleDecisionsProvider({
    apiKey: "google-key",
    baseUrl: BASE,
    timeoutMs: 5_000,
    retryDelaysMs: [1, 2],
    jitterRatio: 0,
    sleep: async () => {},
    random: () => 0,
    filesPollIntervalMs: 1,
    filesPollTimeoutMs: 1_000,
    ...overrides,
  });
}

const QUESTIONS: Record<string, QuestionDef> = {
  is_code: {
    type: "bool",
    instructions: "Это код?",
    true_description: "Есть код.",
    false_description: "Кода нет.",
  },
  language: {
    type: "choice",
    instructions: "Какой язык?",
    options: { js: "JavaScript", python: "Python", other: "другой" },
  },
  quality: {
    type: "score",
    instructions: "Насколько понятно?",
    levels: ["плохо", "средне", "хорошо", "отлично"],
  },
};

const TEXT_RESPONSE = {
  answers: {
    is_code: { type: "noul", noul: 0.00943153, confidence: 0.99056847 },
    language: {
      type: "choice",
      choice: "js",
      probabilities: { js: 0.7, python: 0.2, other: 0.1 },
      confidence: 0.7,
    },
    quality: {
      type: "score",
      score: 2.02217595,
      probabilities: {
        "0": 0.02786598,
        "1": 0.17139247,
        "2": 0.55144117,
        "3": 0.24930038,
      },
      confidence: 0.67497079,
    },
  },
  usage: {
    total_tokens: 1001,
    total_input_tokens: 1001,
    total_output_tokens: 0,
    input_tokens_by_modality: [
      { modality: "text", tokens: 357 },
      { modality: "audio", tokens: 644 },
    ],
  },
};

test("текстовый запрос: input строкой, criteria-маппинг и нормализация ответа", async () => {
  const { fetchImpl, calls } = stubFetch(() => ({ body: TEXT_RESPONSE }));
  const provider = createProvider({ fetchImpl });

  const response = await provider.decide({
    modelAlias: "gemini2",
    state: [{ type: "text", text: "hello" }],
    questions: {
      ...QUESTIONS,
      bare_bool: { type: "bool", instructions: "Без описаний" },
      missing: { type: "bool", instructions: "Пропущенный вопрос" },
    },
  });

  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, `${BASE}/v1beta/decisions`);
  assert.equal(call.method, "POST");
  assert.equal(call.headers["x-goog-api-key"], "google-key");
  assert.equal(call.headers["content-type"], "application/json");
  assert.equal(call.headers["accept"], "application/json");

  const body = call.body as {
    model: string;
    input: unknown;
    questions: Record<string, Record<string, unknown>>;
  };
  assert.equal(body.model, "gemini-decision-2");
  assert.equal(body.input, "hello");

  assert.deepEqual(body.questions["is_code"], {
    type: "noul",
    instructions: "Это код?",
    criteria: {
      true_description: "Есть код.",
      false_description: "Кода нет.",
    },
  });
  assert.deepEqual(body.questions["bare_bool"], {
    type: "noul",
    instructions: "Без описаний",
  });
  assert.equal("criteria" in (body.questions["bare_bool"] ?? {}), false);
  assert.equal("true_description" in (body.questions["is_code"] ?? {}), false);

  assert.deepEqual(body.questions["language"]?.["criteria"], {
    js: "JavaScript",
    python: "Python",
    other: "другой",
  });
  assert.equal("options" in (body.questions["language"] ?? {}), false);
  assert.deepEqual(body.questions["quality"]?.["criteria"], [
    "плохо",
    "средне",
    "хорошо",
    "отлично",
  ]);
  assert.equal("levels" in (body.questions["quality"] ?? {}), false);

  // responseModel всегда null: в нативном ответе Google нет поля model.
  assert.equal(response.responseModel, null);
  assert.equal(typeof response.latencyMs, "number");

  // usage: total_* -> inputTokens/outputTokens + расчётная стоимость $0.10/1M.
  assert.equal(response.usage.inputTokens, 1001);
  assert.equal(response.usage.outputTokens, 0);
  assert.equal(typeof response.usage.costUsd, "number");
  assert.equal(response.usage.costUsd, (1001 / 1_000_000) * 0.1);
  assert.equal("input_tokens_by_modality" in response.usage, false);

  // noul вне [0.01, 0.99] сохраняется без зажима; confidence провайдера как есть.
  const isCode = response.answers["is_code"];
  assert.equal(isCode?.status, "ok");
  assert.equal(isCode?.prob, 0.00943153);
  assert.equal(isCode?.confidence, 0.99056847);
  assert.equal(isCode?.confidenceSource, "provider");

  const language = response.answers["language"];
  assert.equal(language?.choice, "js");
  assert.equal(language?.confidence, 0.7);
  assert.equal(language?.confidenceSource, "provider");
  assert.deepEqual(language?.probabilities, {
    js: 0.7,
    other: 0.1,
    python: 0.2,
  });

  // score.confidence spread-aware: 0.67497079 != max(probabilities) 0.55144117.
  const quality = response.answers["quality"];
  assert.equal(quality?.status, "ok");
  assert.equal(quality?.score, 2.02217595);
  assert.equal(quality?.confidence, 0.67497079);
  assert.equal(quality?.confidenceSource, "provider");
  assert.deepEqual(quality?.probabilities, [
    0.02786598,
    0.17139247,
    0.55144117,
    0.24930038,
  ]);
  assert.notEqual(quality?.confidence, 0.55144117);

  // Пропущенный вопрос: в rawAnswers null, ответ нормализован как error.
  assert.equal(response.rawAnswers["missing"], null);
  assert.equal(response.rawAnswers["is_code"] !== null, true);
  const missing = response.answers["missing"];
  assert.equal(missing?.type, "bool");
  assert.equal(missing?.status, "error");
  assert.equal(missing?.confidence, 0);
  assert.equal(missing?.confidenceSource, "none");
});

test("box-вопрос отклоняется как unsupported_in_mvp до сети", async () => {
  const { fetchImpl, calls } = stubFetch(() => ({ body: {} }));
  await assert.rejects(
    createProvider({ fetchImpl }).decide({
      modelAlias: "gemini2",
      state: [{ type: "text", text: "hi" }],
      questions: {
        box_q: { type: "box", instructions: "Найди объект" },
      },
    }),
    (error: unknown) =>
      error instanceof SchemaError && error.code === "unsupported_in_mvp",
  );
  assert.equal(calls.length, 0);
});

test("inline image/audio/pdf: плоские блоки data/mime_type без Files API", async () => {
  const root = tempRoot();
  try {
    writeFileSync(path.join(root, "frame.png"), PNG_BYTES);
    writeFileSync(path.join(root, "clip.wav"), WAV_BYTES);
    writeFileSync(path.join(root, "doc.pdf"), PDF_BYTES);

    const imagePart: ImagePart = {
      type: "image",
      path: "frame.png",
      mimeType: "image/png",
      bytes: PNG_BYTES.length,
      resolution: "low",
      contentHash: sha256(PNG_BYTES),
    };
    const audioPart: AudioPart = {
      type: "audio",
      path: "clip.wav",
      mimeType: "audio/wav",
      bytes: WAV_BYTES.length,
      contentHash: sha256(WAV_BYTES),
    };
    const pdfPart: PdfPart = {
      type: "pdf",
      path: "doc.pdf",
      mimeType: "application/pdf",
      bytes: PDF_BYTES.length,
      resolution: "low",
      layers: ["page_text", "page_image"],
      pages: { start: 1, end: 2 },
      contentHash: sha256(PDF_BYTES),
    };

    const { fetchImpl, calls } = stubFetch((call): StubReply => {
      assert.equal(call.url, `${BASE}/v1beta/decisions`);
      return {
        body: {
          answers: { is_code: { type: "noul", noul: 0.5 } },
          usage: { total_input_tokens: 10, total_output_tokens: 0 },
        },
      };
    });

    await createProvider({ fetchImpl, allowedRoot: root }).decide({
      modelAlias: "gemini2",
      state: [
        { type: "text", text: "Оцени медиа" },
        imagePart,
        audioPart,
        pdfPart,
      ],
      questions: { is_code: QUESTIONS.is_code },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "POST");
    const body = calls[0]?.body as { input: Array<Record<string, unknown>> };
    assert.ok(Array.isArray(body.input));
    assert.equal(body.input.length, 4);
    assert.deepEqual(body.input[0], { type: "text", text: "Оцени медиа" });
    assert.deepEqual(body.input[1], {
      type: "image",
      data: PNG_BYTES.toString("base64"),
      mime_type: "image/png",
      resolution: "low",
    });
    assert.deepEqual(body.input[2], {
      type: "audio",
      data: WAV_BYTES.toString("base64"),
      mime_type: "audio/wav",
    });
    assert.deepEqual(body.input[3], {
      type: "document",
      data: PDF_BYTES.toString("base64"),
      mime_type: "application/pdf",
      resolution: "low",
      processing: {
        type: "static",
        page_options: {
          content_layers: ["page_text", "page_image"],
          start_page: 1,
          end_page: 2,
        },
      },
    });

    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes("inline_data"), false);
    assert.equal(serialized.includes("data:image"), false);
    assert.equal(serialized.includes("data:audio"), false);
    assert.equal(serialized.includes("data:application"), false);
    const imageBlock = body.input[1] ?? {};
    assert.equal("inline_data" in imageBlock, false);
    assert.equal(
      String(imageBlock["data"]).startsWith("data:"),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("видео: Files API start/upload/poll, блок video и удаление после decisions", async () => {
  const root = tempRoot();
  try {
    writeFileSync(path.join(root, "clip.mp4"), MP4_BYTES);
    let pollCalls = 0;
    const events: string[] = [];

    const { fetchImpl, calls } = stubFetch((call): StubReply => {
      if (
        call.method === "POST" &&
        call.url === `${BASE}/upload/v1beta/files`
      ) {
        assert.equal(call.headers["x-goog-api-key"], "google-key");
        assert.equal(call.headers["x-goog-upload-protocol"], "resumable");
        assert.equal(call.headers["x-goog-upload-command"], "start");
        assert.equal(
          call.headers["x-goog-upload-header-content-length"],
          String(MP4_BYTES.length),
        );
        assert.equal(
          call.headers["x-goog-upload-header-content-type"],
          "video/mp4",
        );
        assert.match(
          call.headers["x-goog-upload-file-name"] ?? "",
          /^decide-mcp-video-[0-9a-f]{12}\.mp4$/,
        );
        assert.deepEqual(call.body, {
          file: {
            display_name: "decide-mcp-media",
            mime_type: "video/mp4",
            size_bytes: MP4_BYTES.length,
          },
        });
        return {
          status: 200,
          headers: {
            // Чужой origin: адаптер обязан переписать host/scheme на baseUrl,
            // сохранив путь и query сессии.
            "x-goog-upload-url":
              "http://upload.google.test/upload/session/1?upload_id=abc",
          },
          body: {},
        };
      }
      if (
        call.method === "POST" &&
        call.url === `${BASE}/upload/session/1?upload_id=abc`
      ) {
        assert.equal(call.headers["x-goog-api-key"], "google-key");
        assert.equal(call.headers["content-type"], "application/json");
        assert.equal(call.headers["x-goog-upload-protocol"], "resumable");
        assert.equal(call.headers["x-goog-upload-command"], "upload, finalize");
        assert.equal(call.headers["x-goog-upload-offset"], "0");
        assert.equal(
          call.headers["x-goog-upload-header-content-length"],
          String(MP4_BYTES.length),
        );
        assert.equal(
          call.headers["x-goog-upload-header-content-type"],
          "video/mp4",
        );
        assert.ok(call.rawBody instanceof Uint8Array);
        assert.ok(Buffer.from(call.rawBody).equals(MP4_BYTES));
        return {
          status: 200,
          headers: { "x-goog-upload-status": "final" },
          body: {
            file: {
              name: "files/f1",
              uri: `${BASE}/v1beta/files/f1`,
              mime_type: "video/mp4",
              size_bytes: MP4_BYTES.length,
              state: "PROCESSING",
            },
          },
        };
      }
      if (
        call.method === "GET" &&
        call.url === `${BASE}/v1beta/files/f1`
      ) {
        assert.equal(call.headers["x-goog-api-key"], "google-key");
        pollCalls += 1;
        if (pollCalls === 1) {
          return {
            status: 200,
            body: { name: "files/f1", state: "PROCESSING" },
          };
        }
        return {
          status: 200,
          body: {
            name: "files/f1",
            uri: `${BASE}/v1beta/files/f1`,
            mime_type: "video/mp4",
            size_bytes: MP4_BYTES.length,
            state: "ACTIVE",
          },
        };
      }
      if (
        call.method === "POST" &&
        call.url === `${BASE}/v1beta/decisions`
      ) {
        events.push("decisions");
        const body = call.body as {
          model: string;
          input: Array<Record<string, unknown>>;
        };
        assert.equal(body.model, "gemini-decision-2");
        assert.ok(Array.isArray(body.input));
        assert.deepEqual(body.input[0], {
          type: "text",
          text: "Что на видео?",
        });
        assert.deepEqual(body.input[1], {
          type: "video",
          uri: `${BASE}/v1beta/files/f1`,
          mime_type: "video/mp4",
          resolution: "low",
          processing: {
            type: "static",
            content_layers: ["frames", "audio"],
            fps: 2,
          },
        });
        const videoBlock = body.input[1] ?? {};
        assert.equal("data" in videoBlock, false);
        assert.equal("inline_data" in videoBlock, false);
        return {
          status: 200,
          body: {
            answers: {
              has_audio: { type: "noul", noul: 0.9, confidence: 0.9 },
            },
            usage: { total_input_tokens: 100, total_output_tokens: 0 },
          },
        };
      }
      if (
        call.method === "DELETE" &&
        call.url === `${BASE}/v1beta/files/f1`
      ) {
        events.push("delete");
        assert.equal(call.headers["x-goog-api-key"], "google-key");
        return { status: 200, body: {} };
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });

    const videoPart: VideoPart = {
      type: "video",
      path: "clip.mp4",
      mimeType: "video/mp4",
      bytes: MP4_BYTES.length,
      resolution: "low",
      fps: 2,
      contentHash: sha256(MP4_BYTES),
    };
    const response = await createProvider({
      fetchImpl,
      allowedRoot: root,
    }).decide({
      modelAlias: "gemini2",
      state: [
        { type: "text", text: "Что на видео?" },
        videoPart,
      ],
      questions: {
        has_audio: { type: "bool", instructions: "Есть звук?" },
      },
    });

    assert.equal(response.answers["has_audio"]?.status, "ok");
    assert.equal(pollCalls, 2);
    assert.deepEqual(events, ["decisions", "delete"]);
    assert.equal(calls.filter((call) => call.method === "DELETE").length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("400 invalid_request: bad_request без ретрая, файл удаляется в finally", async () => {
  const root = tempRoot();
  try {
    writeFileSync(path.join(root, "clip.mp4"), MP4_BYTES);
    const events: string[] = [];

    const { fetchImpl, calls } = stubFetch((call): StubReply => {
      if (
        call.method === "POST" &&
        call.url === `${BASE}/upload/v1beta/files`
      ) {
        return {
          status: 200,
          headers: { "x-goog-upload-url": `${BASE}/upload/session/fail` },
          body: {},
        };
      }
      if (
        call.method === "POST" &&
        call.url === `${BASE}/upload/session/fail`
      ) {
        return {
          status: 200,
          body: {
            file: {
              name: "files/fail",
              uri: `${BASE}/v1beta/files/fail`,
              mime_type: "video/mp4",
              size_bytes: MP4_BYTES.length,
              state: "ACTIVE",
            },
          },
        };
      }
      if (
        call.method === "POST" &&
        call.url === `${BASE}/v1beta/decisions`
      ) {
        events.push("decisions");
        return {
          status: 400,
          body: {
            error: {
              message:
                "Unsupported mime_type 'application/octet-stream' in image content. Only image/* MIME types are supported.",
              code: "invalid_request",
            },
          },
        };
      }
      if (
        call.method === "DELETE" &&
        call.url === `${BASE}/v1beta/files/fail`
      ) {
        events.push("delete");
        return { status: 200, body: {} };
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });

    const provider = createProvider({ fetchImpl, allowedRoot: root });
    const videoPart: VideoPart = {
      type: "video",
      path: "clip.mp4",
      mimeType: "video/mp4",
      bytes: MP4_BYTES.length,
      contentHash: sha256(MP4_BYTES),
    };

    let caught: unknown;
    try {
      await provider.decide({
        modelAlias: "gemini2",
        state: [videoPart],
        questions: { q: { type: "bool", instructions: "Q?" } },
      });
      assert.fail("decide должен упасть на HTTP 400");
    } catch (error) {
      caught = error;
    }

    assert.ok(caught instanceof ProviderError);
    assert.equal(caught.kind, "bad_request");
    assert.equal(caught.status, 400);
    assert.equal(caught.retryable, false);
    assert.equal(caught.splittable, false);
    assert.match(caught.message, /invalid_request/);
    assert.match(caught.message, /Unsupported mime_type/);
    // В тексте ошибки нет base64 содержимого и ключа.
    assert.equal(caught.message.includes(MP4_BYTES.toString("base64")), false);
    assert.equal(caught.message.includes("google-key"), false);

    const decisionCalls = calls.filter(
      (call) =>
        call.method === "POST" && call.url === `${BASE}/v1beta/decisions`,
    );
    const deleteCalls = calls.filter((call) => call.method === "DELETE");
    assert.equal(decisionCalls.length, 1);
    assert.equal(deleteCalls.length, 1);
    assert.deepEqual(events, ["decisions", "delete"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("крупное изображение уходит через Files API; 403 при DELETE не ломает ответ", async () => {
  const root = tempRoot();
  try {
    writeFileSync(path.join(root, "frame.png"), PNG_BYTES);
    const { fetchImpl, calls } = stubFetch((call): StubReply => {
      if (
        call.method === "POST" &&
        call.url === `${BASE}/upload/v1beta/files`
      ) {
        return {
          status: 200,
          headers: { "x-goog-upload-url": `${BASE}/upload/session/img` },
          body: {},
        };
      }
      if (
        call.method === "POST" &&
        call.url === `${BASE}/upload/session/img`
      ) {
        return {
          status: 200,
          body: {
            file: {
              name: "files/img1",
              uri: `${BASE}/v1beta/files/img1`,
              mime_type: "image/png",
              size_bytes: PNG_BYTES.length,
              state: "ACTIVE",
            },
          },
        };
      }
      if (
        call.method === "POST" &&
        call.url === `${BASE}/v1beta/decisions`
      ) {
        const body = call.body as { input: Array<Record<string, unknown>> };
        assert.ok(Array.isArray(body.input));
        assert.deepEqual(body.input[0], {
          type: "image",
          uri: `${BASE}/v1beta/files/img1`,
          mime_type: "image/png",
          resolution: "low",
        });
        const block = body.input[0] ?? {};
        assert.equal("data" in block, false);
        assert.equal("inline_data" in block, false);
        return {
          status: 200,
          body: {
            answers: { q: { type: "noul", noul: 0.4 } },
            usage: { total_input_tokens: 5, total_output_tokens: 0 },
          },
        };
      }
      if (
        call.method === "DELETE" &&
        call.url === `${BASE}/v1beta/files/img1`
      ) {
        // Step 0: после delete Google отвечает 403 PERMISSION_DENIED
        // «or it may not exist»; это штатная очистка.
        return {
          status: 403,
          body: {
            error: {
              code: "PERMISSION_DENIED",
              message: "The caller does not have permission or it may not exist",
            },
          },
        };
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });

    const imagePart: ImagePart = {
      type: "image",
      path: "frame.png",
      mimeType: "image/png",
      bytes: PNG_BYTES.length,
      resolution: "low",
      contentHash: sha256(PNG_BYTES),
    };
    const response = await createProvider({
      fetchImpl,
      allowedRoot: root,
      inlineMaxBytes: 1,
    }).decide({
      modelAlias: "gemini2",
      state: [imagePart],
      questions: { q: { type: "bool", instructions: "Q?" } },
    });

    assert.equal(response.answers["q"]?.status, "ok");
    assert.equal(
      calls.filter((call) => call.method === "DELETE").length,
      1,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("дедупликация Files API по contentHash: одна загрузка и одно удаление", async () => {
  const root = tempRoot();
  try {
    writeFileSync(path.join(root, "clip.mp4"), MP4_BYTES);
    let startCalls = 0;
    let uploadCalls = 0;
    let deleteCalls = 0;

    const { fetchImpl } = stubFetch((call): StubReply => {
      if (
        call.method === "POST" &&
        call.url === `${BASE}/upload/v1beta/files`
      ) {
        startCalls += 1;
        return {
          status: 200,
          headers: { "x-goog-upload-url": `${BASE}/upload/session/dup` },
          body: {},
        };
      }
      if (
        call.method === "POST" &&
        call.url === `${BASE}/upload/session/dup`
      ) {
        uploadCalls += 1;
        return {
          status: 200,
          body: {
            file: {
              name: "files/dup",
              uri: `${BASE}/v1beta/files/dup`,
              mime_type: "video/mp4",
              size_bytes: MP4_BYTES.length,
              state: "ACTIVE",
            },
          },
        };
      }
      if (
        call.method === "POST" &&
        call.url === `${BASE}/v1beta/decisions`
      ) {
        const body = call.body as { input: Array<Record<string, unknown>> };
        assert.equal(body.input.length, 2);
        assert.deepEqual(body.input[0], {
          type: "video",
          uri: `${BASE}/v1beta/files/dup`,
          mime_type: "video/mp4",
          processing: {
            type: "static",
            content_layers: ["frames", "audio"],
            fps: 1,
          },
        });
        assert.deepEqual(body.input[1], body.input[0]);
        return {
          status: 200,
          body: {
            answers: { q: { type: "noul", noul: 0.5 } },
            usage: { total_input_tokens: 1, total_output_tokens: 0 },
          },
        };
      }
      if (
        call.method === "DELETE" &&
        call.url === `${BASE}/v1beta/files/dup`
      ) {
        deleteCalls += 1;
        return { status: 200, body: {} };
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });

    const part: VideoPart = {
      type: "video",
      path: "clip.mp4",
      mimeType: "video/mp4",
      bytes: MP4_BYTES.length,
      contentHash: sha256(MP4_BYTES),
    };
    await createProvider({ fetchImpl, allowedRoot: root }).decide({
      modelAlias: "gemini2",
      state: [part, { ...part }],
      questions: { q: { type: "bool", instructions: "Q?" } },
    });

    assert.equal(startCalls, 1);
    assert.equal(uploadCalls, 1);
    assert.equal(deleteCalls, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("FAILED при опросе Files API — provider_error, файл всё равно удаляется", async () => {
  const root = tempRoot();
  try {
    writeFileSync(path.join(root, "clip.mp4"), MP4_BYTES);
    let deleteCalls = 0;
    const { fetchImpl } = stubFetch((call): StubReply => {
      if (
        call.method === "POST" &&
        call.url === `${BASE}/upload/v1beta/files`
      ) {
        return {
          status: 200,
          headers: { "x-goog-upload-url": `${BASE}/upload/session/failed` },
          body: {},
        };
      }
      if (
        call.method === "POST" &&
        call.url === `${BASE}/upload/session/failed`
      ) {
        return {
          status: 200,
          body: {
            file: {
              name: "files/failed",
              uri: `${BASE}/v1beta/files/failed`,
              mime_type: "video/mp4",
              size_bytes: MP4_BYTES.length,
              state: "PROCESSING",
            },
          },
        };
      }
      if (
        call.method === "GET" &&
        call.url === `${BASE}/v1beta/files/failed`
      ) {
        return { status: 200, body: { name: "files/failed", state: "FAILED" } };
      }
      if (
        call.method === "DELETE" &&
        call.url === `${BASE}/v1beta/files/failed`
      ) {
        deleteCalls += 1;
        return { status: 200, body: {} };
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });

    const part: VideoPart = {
      type: "video",
      path: "clip.mp4",
      mimeType: "video/mp4",
      bytes: MP4_BYTES.length,
      contentHash: sha256(MP4_BYTES),
    };
    await assert.rejects(
      createProvider({ fetchImpl, allowedRoot: root }).decide({
        modelAlias: "gemini2",
        state: [part],
        questions: { q: { type: "bool", instructions: "Q?" } },
      }),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.kind === "provider_error" &&
        error.retryable === false,
    );
    assert.equal(deleteCalls, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("отсутствующий медиа-файл — provider_error до сетевого вызова", async () => {
  const root = tempRoot();
  try {
    const { fetchImpl, calls } = stubFetch(() => ({ body: {} }));
    const part: ImagePart = {
      type: "image",
      path: "missing.png",
      mimeType: "image/png",
      bytes: 10,
      contentHash: "hash-missing",
    };
    await assert.rejects(
      createProvider({ fetchImpl, allowedRoot: root }).decide({
        modelAlias: "gemini2",
        state: [part],
        questions: { q: { type: "bool", instructions: "Q?" } },
      }),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.kind === "provider_error" &&
        error.status === null &&
        error.retryable === false,
    );
    assert.equal(calls.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ретраит 5xx и 429 по политике повторов, затем succeed", async () => {
  const sleeps: number[] = [];
  let decisions = 0;
  const { fetchImpl, calls } = stubFetch((call): StubReply => {
    assert.equal(call.url, `${BASE}/v1beta/decisions`);
    decisions += 1;
    if (decisions === 1) {
      return { status: 503, body: { error: { code: "UNAVAILABLE" } } };
    }
    return {
      status: 200,
      body: {
        answers: { q: { type: "noul", noul: 0.8 } },
        usage: { total_input_tokens: 10, total_output_tokens: 0 },
      },
    };
  });
  const provider = createProvider({
    fetchImpl,
    retryDelaysMs: [1, 2],
    sleep: async (delayMs) => {
      sleeps.push(delayMs);
    },
  });
  const response = await provider.decide({
    modelAlias: "gemini2",
    state: [{ type: "text", text: "hi" }],
    questions: { q: { type: "bool", instructions: "Q?" } },
  });
  assert.equal(response.answers["q"]?.status, "ok");
  assert.equal(calls.length, 2);
  assert.deepEqual(sleeps, [1]);

  const rateSleeps: number[] = [];
  let rateDecisions = 0;
  const rateStub = stubFetch(() => {
    rateDecisions += 1;
    if (rateDecisions === 1) {
      return { status: 429, body: { error: { code: "RESOURCE_EXHAUSTED" } } };
    }
    return {
      status: 200,
      body: { answers: { q: { type: "noul", noul: 0.2 } }, usage: {} },
    };
  });
  const rateProvider = createProvider({
    fetchImpl: rateStub.fetchImpl,
    retryDelaysMs: [1, 2],
    sleep: async (delayMs) => {
      rateSleeps.push(delayMs);
    },
  });
  const rateResponse = await rateProvider.decide({
    modelAlias: "gemini2",
    state: [{ type: "text", text: "hi" }],
    questions: { q: { type: "bool", instructions: "Q?" } },
  });
  assert.equal(rateResponse.answers["q"]?.status, "ok");
  assert.equal(rateStub.calls.length, 2);
  assert.deepEqual(rateSleeps, [1]);
});

test("сетевой сбой ретраится как retryable provider_error", async () => {
  let attempts = 0;
  const fetchImpl = (async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("network down");
    return new Response(
      JSON.stringify({
        answers: { q: { type: "noul", noul: 0.3 } },
        usage: { total_input_tokens: 2, total_output_tokens: 0 },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  const response = await createProvider({ fetchImpl }).decide({
    modelAlias: "gemini2",
    state: [{ type: "text", text: "hi" }],
    questions: { q: { type: "bool", instructions: "Q?" } },
  });
  assert.equal(attempts, 2);
  assert.equal(response.answers["q"]?.status, "ok");
});

test("classifyGoogleHttpError: 400 invalid_request — bad_request, не safety", () => {
  const error = classifyGoogleHttpError(
    400,
    JSON.stringify({
      error: {
        message:
          "Unsupported mime_type 'application/octet-stream' in image content.",
        code: "invalid_request",
      },
    }),
  );
  assert.equal(error.kind, "bad_request");
  assert.equal(error.status, 400);
  assert.equal(error.retryable, false);
  assert.equal(error.splittable, false);
  assert.match(error.message, /invalid_request/);
  assert.match(error.message, /Unsupported mime_type/);

  const rate = classifyGoogleHttpError(429, "{}");
  assert.equal(rate.kind, "rate_limited");
  assert.equal(rate.retryable, true);

  const server = classifyGoogleHttpError(503, "{}");
  assert.equal(server.kind, "provider_error");
  assert.equal(server.retryable, true);

  const other = classifyGoogleHttpError(403, "{}");
  assert.equal(other.kind, "provider_error");
  assert.equal(other.retryable, false);
});

test("baseUrl по умолчанию, fetchCatalog без сети и вывод базы из decisionsUrl", async () => {
  const { fetchImpl, calls } = stubFetch(() => ({
    body: { answers: {}, usage: {} },
  }));
  const provider = new GoogleDecisionsProvider({
    apiKey: "key",
    decisionsUrl: "https://proxy.test/google/v1beta/decisions",
    fetchImpl,
  });
  assert.deepEqual(await provider.fetchCatalog(), []);
  assert.equal(calls.length, 0);

  await provider.decide({
    modelAlias: "gemini2",
    state: [{ type: "text", text: "hi" }],
    questions: {},
  });
  assert.equal(calls[0]?.url, "https://proxy.test/google/v1beta/decisions");

  const defaultProvider = new GoogleDecisionsProvider({
    apiKey: "key",
    fetchImpl,
  });
  await defaultProvider.decide({
    modelAlias: "gemini2",
    state: [{ type: "text", text: "hi" }],
    questions: {},
  });
  assert.equal(
    calls[1]?.url,
    `${DEFAULT_GOOGLE_BASE_URL}/v1beta/decisions`,
  );
});


test("Google URL: HTTPS image с mime_type и YouTube video без mime_type + offsets", async () => {
  const { fetchImpl, calls } = stubFetch((call): StubReply => {
    assert.equal(call.url, `${BASE}/v1beta/decisions`);
    return {
      body: {
        answers: { is_code: { type: "noul", noul: 0.5 } },
        usage: {
          total_input_tokens: 601,
          total_output_tokens: 0,
          input_tokens_by_modality: [
            { modality: "text", tokens: 105 },
            { modality: "image", tokens: 315 },
            { modality: "audio", tokens: 181 },
          ],
        },
      },
    };
  });
  const provider = createProvider({ fetchImpl });

  const imageResponse = await provider.decide({
    modelAlias: "gemini2",
    state: [
      {
        type: "image",
        url: "https://93.184.216.34/frame.png",
        mimeType: "image/png",
        resolution: "low",
        contentHash: "url-image",
      },
    ],
    questions: { is_code: QUESTIONS.is_code },
  });
  assert.equal(imageResponse.answers["is_code"]?.status, "ok");
  assert.deepEqual(
    (calls[0]?.body as { input: unknown[] }).input[0],
    {
      type: "image",
      uri: "https://93.184.216.34/frame.png",
      mime_type: "image/png",
      resolution: "low",
    },
  );
  assert.equal(
    imageResponse.usage.providerMeta?.["provider"],
    "google",
  );
  assert.deepEqual(
    imageResponse.usage.providerMeta?.["input_tokens_by_modality"],
    [
      { modality: "text", tokens: 105 },
      { modality: "image", tokens: 315 },
      { modality: "audio", tokens: 181 },
    ],
  );
  assert.equal(imageResponse.usage.providerMeta?.["cost_usd"], (601 / 1_000_000) * 0.1);

  await provider.decide({
    modelAlias: "gemini2",
    state: [
      {
        type: "video",
        url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
        mimeType: "video/mp4",
        resolution: "low",
        fps: 1,
        content_layers: ["frames", "audio"],
        start_offset: "0s",
        end_offset: "5s",
        contentHash: "url-youtube",
      },
    ],
    questions: { is_code: QUESTIONS.is_code },
  });
  assert.deepEqual(
    (calls[1]?.body as { input: unknown[] }).input[0],
    {
      type: "video",
      uri: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      resolution: "low",
      processing: {
        type: "static",
        content_layers: ["frames", "audio"],
        fps: 1,
        start_offset: "0s",
        end_offset: "5s",
      },
    },
  );
});

test("Google: PDF page_options, audio/l16 sample_rate/channels и providerMeta", async () => {
  const root = tempRoot();
  try {
    writeFileSync(path.join(root, "doc.pdf"), PDF_BYTES);
    writeFileSync(path.join(root, "sound.l16"), Buffer.alloc(320, 1));
    const { fetchImpl, calls } = stubFetch((): StubReply => ({
      body: {
        answers: { is_code: { type: "noul", noul: 0.4 } },
        usage: {
          total_input_tokens: 142,
          total_output_tokens: 0,
          input_tokens_by_modality: [
            { modality: "text", tokens: 82 },
            { modality: "audio", tokens: 60 },
          ],
        },
      },
    }));
    const provider = createProvider({ fetchImpl, allowedRoot: root });

    const response = await provider.decide({
      modelAlias: "gemini2",
      state: [
        {
          type: "pdf",
          path: "doc.pdf",
          mimeType: "application/pdf",
          bytes: PDF_BYTES.length,
          resolution: "low",
          page_options: {
            content_layers: ["page_image"],
            start_page: 1,
            end_page: 2,
          },
          contentHash: sha256(PDF_BYTES),
        },
        {
          type: "audio",
          path: "sound.l16",
          mimeType: "audio/l16",
          bytes: 320,
          sampleRate: 16000,
          channels: 1,
          contentHash: sha256(Buffer.alloc(320, 1)),
        },
      ],
      questions: { is_code: QUESTIONS.is_code },
    });
    assert.equal(response.usage.providerMeta?.["provider"], "google");
    const input = (calls[0]?.body as { input: Array<Record<string, unknown>> }).input;
    assert.equal(input.length, 2);
    assert.deepEqual(input[0], {
      type: "document",
      data: PDF_BYTES.toString("base64"),
      mime_type: "application/pdf",
      resolution: "low",
      processing: {
        type: "static",
        page_options: { content_layers: ["page_image"], start_page: 1, end_page: 2 },
      },
    });
    assert.deepEqual(input[1], {
      type: "audio",
      data: Buffer.alloc(320, 1).toString("base64"),
      mime_type: "audio/l16",
      sample_rate: 16000,
      channels: 1,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
