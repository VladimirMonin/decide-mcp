/**
 * Нативный адаптер Google AI Studio Decisions API (v1beta, `gemini-decision-2`).
 *
 * Фактический формат зафиксирован Шагом 0 2026-12-16
 * (docs/verification/step0-gemini-d2-2026-12-16.md,
 * docs/architecture/providers-and-models.md §2):
 * - `POST /v1beta/decisions`, тело `{ model, input, questions }`;
 * - для текста `input` — строка, для медиа — массив типизированных блоков
 *   (`image`/`audio`/`document` inline с плоским `data` base64 без `data:`,
 *   `video` и крупные файлы — через Files API `uri`);
 * - в ответе только `answers` и `usage` (`total_input_tokens`/`total_output_tokens`),
 *   поля `model` нет -> `responseModel: null`;
 * - `HTTP 400` с `error.code: "invalid_request"` — ошибка контракта
 *   (`bad_request`), не safety и не повод делить или ретраить батч;
 * - загруженные через Files API файлы удаляются в `finally` всегда, а 403
 *   при удалении считается подтверждением очистки.
 *
 * Ключ, base64 и содержимое файлов не попадают в логи и тексты ошибок.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  AudioPart,
  ContentPart,
  ImagePart,
  PdfPart,
  VideoPart,
} from "../media.js";
import { getModel } from "../registry.js";
import { SchemaError, type QuestionDef } from "../schema.js";
import { isYouTubeUrl } from "../url.js";
import { normalizeAnswer } from "./systemone.js";
import {
  ProviderError,
  type CatalogModelInfo,
  type DecisionProvider,
  type NormalizedAnswer,
  type ProviderBatchRequest,
  type ProviderBatchResponse,
  type ProviderUsage,
} from "./types.js";

export const DEFAULT_GOOGLE_BASE_URL =
  "https://generativelanguage.googleapis.com";

const DEFAULT_TIMEOUT_MS = 30_000;
/** Та же политика повторов, что у SystemOne: 1s, 3s, 7s + джиттер. */
const DEFAULT_RETRY_DELAYS_MS = [1_000, 3_000, 7_000] as const;
const DEFAULT_JITTER_RATIO = 0.3;
const DEFAULT_INLINE_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_FILES_POLL_INTERVAL_MS = 500;
const DEFAULT_FILES_POLL_TIMEOUT_MS = 30_000;
/** Тариф Google: $0.10 / 1M входных токенов, $0 / 1M выходных. */
const INPUT_USD_PER_MILLION = 0.1;
const OUTPUT_USD_PER_MILLION = 0;

export interface GoogleDecisionsProviderOptions {
  apiKey: string;
  /** База API; по умолчанию DEFAULT_GOOGLE_BASE_URL. */
  baseUrl?: string;
  /** Полный URL decisions; без baseUrl база выводится удалением `/v1beta/decisions`. */
  decisionsUrl?: string;
  timeoutMs?: number;
  /** Корень для относительных путей медиа-частей. */
  allowedRoot?: string;
  fetchImpl?: typeof fetch;
  retryDelaysMs?: readonly number[];
  jitterRatio?: number;
  sleep?: (delayMs: number) => Promise<void>;
  random?: () => number;
  /** Порог inline base64: файлы больше уходят через Files API. */
  inlineMaxBytes?: number;
  filesPollIntervalMs?: number;
  filesPollTimeoutMs?: number;
}

interface UploadedFile {
  name: string;
  uri: string;
  mimeType: string;
  sizeBytes: number;
  state: string | null;
}

interface GoogleQuestion {
  type: "noul" | "choice" | "score";
  instructions: string;
  criteria?: Record<string, string> | string[];
}

type MediaContentPart = ImagePart | AudioPart | VideoPart | PdfPart;

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function deriveBaseUrlFromDecisions(decisionsUrl: string): string {
  const trimmed = stripTrailingSlash(decisionsUrl.trim());
  const suffix = "/v1beta/decisions";
  if (trimmed.endsWith(suffix)) {
    const base = trimmed.slice(0, -suffix.length);
    if (base.length > 0) return base;
  }
  try {
    return new URL(trimmed).origin;
  } catch {
    return DEFAULT_GOOGLE_BASE_URL;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Классифицирует HTTP-ошибку Google Decisions API.
 * 429 -> rate_limited (retryable); 5xx -> provider_error (retryable);
 * любой 400 (включая `error.code: "invalid_request"`) -> bad_request
 * (не safety, не splittable, не retryable); прочие -> provider_error.
 */
export function classifyGoogleHttpError(
  status: number,
  text: string,
): ProviderError {
  const parsed = parseJson(text);
  const root = asRecord(parsed);
  const errorBody = root ? asRecord(root["error"]) : null;
  const code = asString(errorBody?.["code"]);
  const message = (
    asString(errorBody?.["message"]) ?? text.slice(0, 300)
  ).slice(0, 500);
  const summary = [code ?? `HTTP ${status}`, message]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(": ");
  const body = parsed ?? text;

  if (status === 429) {
    return new ProviderError("rate_limited", summary, {
      status,
      retryable: true,
      body,
    });
  }
  if (status >= 500) {
    return new ProviderError("provider_error", summary, {
      status,
      retryable: true,
      body,
    });
  }
  if (status === 400) {
    return new ProviderError("bad_request", summary, {
      status,
      retryable: false,
      body,
    });
  }
  return new ProviderError("provider_error", summary, {
    status,
    retryable: false,
    body,
  });
}

function toGoogleQuestion(question: QuestionDef): GoogleQuestion {
  switch (question.type) {
    case "bool": {
      const mapped: GoogleQuestion = {
        type: "noul",
        instructions: question.instructions,
      };
      const criteria: Record<string, string> = {};
      if (question.true_description !== undefined) {
        criteria["true_description"] = question.true_description;
      }
      if (question.false_description !== undefined) {
        criteria["false_description"] = question.false_description;
      }
      if (Object.keys(criteria).length > 0) mapped.criteria = criteria;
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

function mapQuestions(
  questions: Record<string, QuestionDef>,
): Record<string, GoogleQuestion> {
  const mapped: Record<string, GoogleQuestion> = {};
  for (const [key, question] of Object.entries(questions)) {
    mapped[key] = toGoogleQuestion(question);
  }
  return mapped;
}

function parseUsage(value: unknown): ProviderUsage {
  const usage = asRecord(value) ?? {};
  const inputTokens =
    asNumber(usage["total_input_tokens"]) ??
    asNumber(usage["input_tokens"]) ??
    0;
  const outputTokens =
    asNumber(usage["total_output_tokens"]) ??
    asNumber(usage["output_tokens"]) ??
    0;
  const costUsd =
    (inputTokens / 1_000_000) * INPUT_USD_PER_MILLION +
    (outputTokens / 1_000_000) * OUTPUT_USD_PER_MILLION;
  const providerMeta: Record<string, unknown> = { provider: "google" };
  const byModality = usage["input_tokens_by_modality"];
  if (Array.isArray(byModality)) {
    providerMeta["input_tokens_by_modality"] = byModality;
  }
  const totalTokens = asNumber(usage["total_tokens"]);
  if (totalTokens !== null) providerMeta["total_tokens"] = totalTokens;
  providerMeta["cost_usd"] = costUsd;
  return { inputTokens, outputTokens, costUsd, providerMeta };
}

function parseSuccess(
  text: string,
  questions: Record<string, QuestionDef>,
  latencyMs: number,
): ProviderBatchResponse {
  const parsed = parseJson(text);
  const root = asRecord(parsed);
  const rawAnswerMap = root ? asRecord(root["answers"]) : null;
  if (!root || !rawAnswerMap) {
    throw new ProviderError(
      "provider_error",
      "В ответе провайдера нет поля answers",
      { status: 200, retryable: false, body: parsed ?? text.slice(0, 500) },
    );
  }

  const answers: Record<string, NormalizedAnswer> = {};
  const rawAnswers: Record<string, unknown> = { ...rawAnswerMap };
  for (const [key, question] of Object.entries(questions)) {
    if (!(key in rawAnswers)) rawAnswers[key] = null;
    answers[key] = normalizeAnswer(rawAnswerMap[key], question);
  }

  const usage = parseUsage(root["usage"]);
  return {
    answers,
    rawAnswers,
    usage,
    latencyMs,
    // В нативном Google Decisions API нет поля model (Step 0).
    responseModel: null,
    providerMeta: usage.providerMeta,
  };
}

function pdfProcessing(part: PdfPart): Record<string, unknown> | undefined {
  const layers =
    part.page_options?.content_layers ?? part.content_layers ?? part.layers;
  const start = part.page_options?.start_page ?? part.pages?.start;
  const end = part.page_options?.end_page ?? part.pages?.end;
  if (layers === undefined && start === undefined && end === undefined) {
    return undefined;
  }
  const pageOptions: Record<string, unknown> = {};
  if (layers !== undefined) pageOptions["content_layers"] = [...layers];
  if (start !== undefined) pageOptions["start_page"] = start;
  if (end !== undefined) pageOptions["end_page"] = end;
  return { type: "static", page_options: pageOptions };
}

function videoProcessing(part: VideoPart): Record<string, unknown> {
  const processing: Record<string, unknown> = {
    type: "static",
    content_layers: [
      ...(part.content_layers ?? part.layers ?? ["frames", "audio"]),
    ],
    fps: part.fps ?? 1,
  };
  if (part.start_offset !== undefined) {
    processing["start_offset"] = part.start_offset;
  }
  if (part.end_offset !== undefined) {
    processing["end_offset"] = part.end_offset;
  }
  return processing;
}

function extensionForMime(mimeType: string): string {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const known: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/heic": "heic",
    "image/heif": "heif",
    "image/bmp": "bmp",
    "image/tiff": "tiff",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/aac": "aac",
    "audio/flac": "flac",
    "audio/ogg": "ogg",
    "audio/opus": "opus",
    "audio/webm": "webm",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
    "video/mpeg": "mpeg",
    "video/x-msvideo": "avi",
    "video/x-flv": "flv",
    "application/pdf": "pdf",
  };
  const mapped = known[normalized];
  if (mapped !== undefined) return mapped;
  const subtype = normalized.includes("/")
    ? (normalized.split("/")[1] ?? "")
    : normalized;
  const cleaned = subtype.replace(/[^a-z0-9]/g, "");
  return cleaned.length > 0 && cleaned.length <= 10 ? cleaned : "bin";
}

function uploadFileName(part: MediaContentPart): string {
  const safeHash =
    part.contentHash.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) ||
    "000000000000";
  const ext = extensionForMime(part.mimeType);
  return `decide-mcp-${part.type}-${safeHash}.${ext}`;
}

function rewriteUploadUrl(uploadUrl: string, baseUrl: string): string {
  try {
    const base = new URL(baseUrl);
    const target = new URL(uploadUrl, baseUrl);
    // SDK переписывает host/scheme на origin конфигурации (прокси/локальный
    // stub), сохраняя путь и query сессии загрузки.
    target.protocol = base.protocol;
    target.host = base.host;
    return target.toString();
  } catch {
    return uploadUrl;
  }
}

function isPendingState(state: string | null): boolean {
  return (
    state === null ||
    state === "" ||
    state === "PROCESSING" ||
    state === "STATE_UNSPECIFIED"
  );
}

export class GoogleDecisionsProvider implements DecisionProvider {
  readonly name = "google";

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly decisionsUrl: string;
  private readonly timeoutMs: number;
  private readonly allowedRoot: string;
  private readonly fetchImpl: typeof fetch;
  private readonly retryDelaysMs: readonly number[];
  private readonly jitterRatio: number;
  private readonly sleep: (delayMs: number) => Promise<void>;
  private readonly random: () => number;
  private readonly inlineMaxBytes: number;
  private readonly filesPollIntervalMs: number;
  private readonly filesPollTimeoutMs: number;

  constructor(options: GoogleDecisionsProviderOptions) {
    this.apiKey = options.apiKey;
    const decisionsUrl =
      options.decisionsUrl !== undefined && options.decisionsUrl.trim().length > 0
        ? options.decisionsUrl.trim()
        : undefined;
    const baseUrl =
      options.baseUrl !== undefined && options.baseUrl.trim().length > 0
        ? stripTrailingSlash(options.baseUrl.trim())
        : decisionsUrl !== undefined
          ? deriveBaseUrlFromDecisions(decisionsUrl)
          : DEFAULT_GOOGLE_BASE_URL;
    this.baseUrl = baseUrl;
    this.decisionsUrl = decisionsUrl ?? `${baseUrl}/v1beta/decisions`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.allowedRoot = options.allowedRoot ?? process.cwd();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.jitterRatio = options.jitterRatio ?? DEFAULT_JITTER_RATIO;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.inlineMaxBytes = options.inlineMaxBytes ?? DEFAULT_INLINE_MAX_BYTES;
    this.filesPollIntervalMs =
      options.filesPollIntervalMs ?? DEFAULT_FILES_POLL_INTERVAL_MS;
    this.filesPollTimeoutMs =
      options.filesPollTimeoutMs ?? DEFAULT_FILES_POLL_TIMEOUT_MS;
  }

  async fetchCatalog(): Promise<CatalogModelInfo[]> {
    // Паспорт Gemini Decision 2 статический (MODEL_REGISTRY); сети нет.
    return [];
  }

  async decide(request: ProviderBatchRequest): Promise<ProviderBatchResponse> {
    const model = getModel(request.modelAlias, this.name);
    const hasMedia = request.state.some((part) => part.type !== "text");
    if (hasMedia && !model.supportsMedia) {
      throw new ProviderError(
        "unsupported_media_for_provider",
        `Модель ${request.modelAlias} (${model.modelId}) у провайдера ${this.name} не поддерживает медиа-части в state`,
        { status: null, retryable: false },
      );
    }

    const startedMs = Date.now();
    const uploaded: UploadedFile[] = [];
    const uploadCache = new Map<string, UploadedFile>();

    try {
      const input = await this.buildInput(request.state, uploaded, uploadCache);
      const body = {
        model: model.modelId,
        input,
        questions: mapQuestions(request.questions),
      };

      let lastError: ProviderError | null = null;
      for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt += 1) {
        if (attempt > 0) await this.sleep(this.delayFor(attempt - 1));
        try {
          const response = await this.post(body, request.extraHeaders);
          if (response.status >= 200 && response.status < 300) {
            return parseSuccess(
              response.text,
              request.questions,
              Date.now() - startedMs,
            );
          }

          const error = classifyGoogleHttpError(
            response.status,
            response.text,
          );
          if (!error.retryable || attempt === this.retryDelaysMs.length) {
            throw error;
          }
          lastError = error;
        } catch (thrown) {
          const error =
            thrown instanceof ProviderError
              ? thrown
              : new ProviderError(
                  "provider_error",
                  thrown instanceof Error
                    ? thrown.message
                    : String(thrown),
                  { status: null, retryable: true },
                );
          if (!error.retryable || attempt === this.retryDelaysMs.length) {
            throw error;
          }
          lastError = error;
        }
      }

      throw (
        lastError ??
        new ProviderError("provider_error", "Провайдер не ответил", {
          status: null,
          retryable: false,
        })
      );
    } finally {
      await this.deleteUploadedFiles(uploaded);
    }
  }

  private delayFor(index: number): number {
    const base = this.retryDelaysMs[index] ?? 0;
    return Math.round(base * (1 + this.random() * this.jitterRatio));
  }

  private async post(
    body: unknown,
    extraHeaders: Record<string, string> | undefined,
  ): Promise<{ status: number; text: string }> {
    const response = await this.fetchImpl(this.decisionsUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-goog-api-key": this.apiKey,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    return { status: response.status, text: await response.text() };
  }

  private resolveMediaPath(part: MediaContentPart): string {
    if (part.path === undefined) {
      throw new ProviderError(
        "provider_error",
        `У медиа-части ${part.type} нет локального path`,
        { status: null, retryable: false },
      );
    }
    return path.isAbsolute(part.path)
      ? part.path
      : path.resolve(this.allowedRoot, part.path);
  }

  private async readMediaBytes(part: MediaContentPart): Promise<Buffer> {
    const absolute = this.resolveMediaPath(part);
    try {
      return await readFile(absolute);
    } catch {
      throw new ProviderError(
        "provider_error",
        `Не удалось прочитать медиа-файл ${part.type}: ${path.basename(absolute)}`,
        { status: null, retryable: false },
      );
    }
  }

  private async buildInput(
    parts: ContentPart[],
    uploaded: UploadedFile[],
    uploadCache: Map<string, UploadedFile>,
  ): Promise<string | Array<Record<string, unknown>>> {
    if (parts.length === 1 && parts[0]?.type === "text") {
      return parts[0].text;
    }

    const blocks: Array<Record<string, unknown>> = [];
    for (const part of parts) {
      if (part.type === "text") {
        blocks.push({ type: "text", text: part.text });
        continue;
      }

      if (part.url !== undefined) {
        if (part.type === "video") {
          if (!isYouTubeUrl(part.url)) {
            throw new ProviderError(
              "unsupported_media_for_provider",
              "Google: HTTPS URL подтверждён Step 0 только для image (YouTube — для video)",
              { status: null, retryable: false },
            );
          }
        } else if (part.type !== "image") {
          throw new ProviderError(
            "unsupported_media_for_provider",
            "Google: HTTPS URL подтверждён Step 0 только для image (YouTube — для video)",
            { status: null, retryable: false },
          );
        }
        blocks.push(this.remoteMediaBlock(part));
        continue;
      }

      const bytes = await this.readMediaBytes(part);

      if (part.type === "video") {
        const file = await this.ensureUploaded(
          part,
          bytes,
          uploaded,
          uploadCache,
        );
        const block: Record<string, unknown> = {
          type: "video",
          uri: file.uri,
          mime_type: part.mimeType,
        };
        if (part.resolution !== undefined) {
          block["resolution"] = part.resolution;
        }
        block["processing"] = videoProcessing(part);
        blocks.push(block);
        continue;
      }

      if (bytes.length > this.inlineMaxBytes) {
        const file = await this.ensureUploaded(
          part,
          bytes,
          uploaded,
          uploadCache,
        );
        blocks.push(this.filesMediaBlock(part, file.uri));
      } else {
        blocks.push(this.inlineMediaBlock(part, bytes));
      }
    }
    return blocks;
  }

  private inlineMediaBlock(
    part: ImagePart | AudioPart | PdfPart,
    bytes: Buffer,
  ): Record<string, unknown> {
    const data = bytes.toString("base64");
    if (part.type === "image") {
      const block: Record<string, unknown> = {
        type: "image",
        data,
        mime_type: part.mimeType,
      };
      if (part.resolution !== undefined) {
        block["resolution"] = part.resolution;
      }
      return block;
    }
    if (part.type === "audio") {
      const block: Record<string, unknown> = {
        type: "audio",
        data,
        mime_type: part.mimeType,
      };
      if (part.sampleRate !== undefined) block["sample_rate"] = part.sampleRate;
      if (part.channels !== undefined) block["channels"] = part.channels;
      return block;
    }
    const block: Record<string, unknown> = {
      type: "document",
      data,
      mime_type: part.mimeType,
    };
    if (part.resolution !== undefined) {
      block["resolution"] = part.resolution;
    }
    const processing = pdfProcessing(part);
    if (processing !== undefined) block["processing"] = processing;
    return block;
  }

  private remoteMediaBlock(
    part: ImagePart | VideoPart,
  ): Record<string, unknown> {
    const rawUrl = part.url as string;
    const youtube = part.type === "video";
    const block: Record<string, unknown> = {
      type: part.type,
      uri: rawUrl,
    };
    // Step 0: YouTube URL принят без mime_type; HTTPS image — с mime_type.
    if (!youtube) block["mime_type"] = part.mimeType;
    if (part.resolution !== undefined) block["resolution"] = part.resolution;
    if (part.type === "video") {
      block["processing"] = videoProcessing(part);
    }
    return block;
  }

  private filesMediaBlock(
    part: ImagePart | AudioPart | PdfPart,
    uri: string,
  ): Record<string, unknown> {
    const blockType = part.type === "pdf" ? "document" : part.type;
    const block: Record<string, unknown> = {
      type: blockType,
      uri,
      mime_type: part.mimeType,
    };
    if (part.type === "image" || part.type === "pdf") {
      if (part.resolution !== undefined) {
        block["resolution"] = part.resolution;
      }
    }
    if (part.type === "audio") {
      if (part.sampleRate !== undefined) block["sample_rate"] = part.sampleRate;
      if (part.channels !== undefined) block["channels"] = part.channels;
    }
    if (part.type === "pdf") {
      const processing = pdfProcessing(part);
      if (processing !== undefined) block["processing"] = processing;
    }
    return block;
  }

  private async ensureUploaded(
    part: MediaContentPart,
    bytes: Buffer,
    uploaded: UploadedFile[],
    cache: Map<string, UploadedFile>,
  ): Promise<UploadedFile> {
    const cached = cache.get(part.contentHash);
    if (cached !== undefined) return cached;
    const file = await this.uploadFile(part, bytes, uploaded);
    cache.set(part.contentHash, file);
    return file;
  }

  private async filesFetch(
    url: string,
    init: RequestInit,
    context: string,
  ): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch {
      throw new ProviderError(
        "provider_error",
        `Files API: сетевой сбой (${context})`,
        { status: null, retryable: false },
      );
    }
  }

  private async uploadFile(
    part: MediaContentPart,
    bytes: Buffer,
    uploaded: UploadedFile[],
  ): Promise<UploadedFile> {
    const safeName = uploadFileName(part);
    const size = bytes.length;

    const startResponse = await this.filesFetch(
      `${this.baseUrl}/upload/v1beta/files`,
      {
        method: "POST",
        headers: {
          "x-goog-api-key": this.apiKey,
          "Content-Type": "application/json",
          "X-Goog-Upload-Protocol": "resumable",
          "X-Goog-Upload-Command": "start",
          "X-Goog-Upload-Header-Content-Length": String(size),
          "X-Goog-Upload-Header-Content-Type": part.mimeType,
          "X-Goog-Upload-File-Name": safeName,
        },
        body: JSON.stringify({
          file: {
            display_name: "decide-mcp-media",
            mime_type: part.mimeType,
            size_bytes: size,
          },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
      "start",
    );
    const startText = await startResponse.text();
    if (startResponse.status < 200 || startResponse.status >= 300) {
      throw classifyGoogleHttpError(startResponse.status, startText);
    }
    const uploadUrl = startResponse.headers.get("x-goog-upload-url");
    if (uploadUrl === null || uploadUrl.length === 0) {
      throw new ProviderError(
        "provider_error",
        "Files API не вернул x-goog-upload-url",
        {
          status: startResponse.status,
          retryable: false,
          body: parseJson(startText) ?? startText.slice(0, 300),
        },
      );
    }

    const targetUrl = rewriteUploadUrl(uploadUrl, this.baseUrl);
    const uploadResponse = await this.filesFetch(
      targetUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.apiKey,
          "X-Goog-Upload-Protocol": "resumable",
          "X-Goog-Upload-Command": "upload, finalize",
          "X-Goog-Upload-Offset": "0",
          "X-Goog-Upload-Header-Content-Length": String(size),
          "X-Goog-Upload-Header-Content-Type": part.mimeType,
        },
        body: new Uint8Array(bytes),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
      "upload",
    );
    const uploadText = await uploadResponse.text();
    if (uploadResponse.status < 200 || uploadResponse.status >= 300) {
      throw classifyGoogleHttpError(uploadResponse.status, uploadText);
    }
    const uploadJson = asRecord(parseJson(uploadText));
    const fileRecord = uploadJson ? asRecord(uploadJson["file"]) : null;
    const name = asString(fileRecord?.["name"]);
    const uri = asString(fileRecord?.["uri"]);
    if (
      fileRecord === null ||
      name === null ||
      name.length === 0 ||
      uri === null ||
      uri.length === 0
    ) {
      throw new ProviderError(
        "provider_error",
        "Files API вернул ответ без file.name/file.uri",
        { status: uploadResponse.status, retryable: false },
      );
    }

    let file: UploadedFile = {
      name,
      uri,
      mimeType: asString(fileRecord["mime_type"]) ?? part.mimeType,
      sizeBytes: asNumber(fileRecord["size_bytes"]) ?? size,
      state: asString(fileRecord["state"]),
    };
    // Файл создан — с этого момента он обязательно попадёт в cleanup.
    uploaded.push(file);

    if (file.state === "FAILED") {
      throw new ProviderError(
        "provider_error",
        "Files API: файл не активирован (FAILED)",
        { status: uploadResponse.status, retryable: false },
      );
    }
    if (isPendingState(file.state)) {
      file = await this.waitForActive(file);
    }
    return file;
  }

  private async waitForActive(initial: UploadedFile): Promise<UploadedFile> {
    const startedMs = Date.now();
    let current = initial;

    for (;;) {
      if (Date.now() - startedMs >= this.filesPollTimeoutMs) {
        throw new ProviderError(
          "provider_error",
          `Files API: файл не перешёл в ACTIVE за ${this.filesPollTimeoutMs} мс`,
          { status: null, retryable: false },
        );
      }
      await this.sleep(this.filesPollIntervalMs);

      const resource = current.name.replace(/^\/+/, "");
      const response = await this.filesFetch(
        `${this.baseUrl}/v1beta/${resource}`,
        {
          method: "GET",
          headers: {
            "x-goog-api-key": this.apiKey,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        },
        "poll",
      );
      const text = await response.text();
      if (response.status < 200 || response.status >= 300) {
        throw new ProviderError(
          "provider_error",
          "Files API: не удалось опросить состояние файла",
          { status: response.status, retryable: false },
        );
      }
      const parsed = parseJson(text);
      const root = asRecord(parsed);
      const fileRecord = root
        ? (asRecord(root["file"]) ?? root)
        : null;
      if (fileRecord === null) {
        throw new ProviderError(
          "provider_error",
          "Files API вернул не-JSON ответ при опросе файла",
          { status: response.status, retryable: false },
        );
      }
      const state = asString(fileRecord["state"]);
      current = {
        name: asString(fileRecord["name"]) ?? current.name,
        uri: asString(fileRecord["uri"]) ?? current.uri,
        mimeType: asString(fileRecord["mime_type"]) ?? current.mimeType,
        sizeBytes: asNumber(fileRecord["size_bytes"]) ?? current.sizeBytes,
        state,
      };
      if (state === "ACTIVE") return current;
      if (state === "FAILED") {
        throw new ProviderError(
          "provider_error",
          "Files API: файл не активирован (FAILED)",
          { status: response.status, retryable: false },
        );
      }
      if (!isPendingState(state)) {
        throw new ProviderError(
          "provider_error",
          "Files API: файл не активирован",
          { status: response.status, retryable: false },
        );
      }
    }
  }

  private async deleteUploadedFiles(uploaded: UploadedFile[]): Promise<void> {
    const seen = new Set<string>();
    for (const file of uploaded) {
      if (seen.has(file.name)) continue;
      seen.add(file.name);
      try {
        const resource = file.name.replace(/^\/+/, "");
        const response = await this.fetchImpl(
          `${this.baseUrl}/v1beta/${resource}`,
          {
            method: "DELETE",
            headers: { "x-goog-api-key": this.apiKey },
            signal: AbortSignal.timeout(this.timeoutMs),
          },
        );
        // Тело не нужно, но чтение закрывает соединение; ошибки проглатываем.
        try {
          await response.text();
        } catch {
          // best-effort cleanup
        }
        // 2xx, 404 и 403 (PERMISSION_DENIED «or it may not exist») считаются
        // завершённой очисткой; любые другие ошибки тоже не меняют исход.
      } catch {
        // best-effort cleanup: исходные ошибки decide сохраняются
      }
    }
  }
}
