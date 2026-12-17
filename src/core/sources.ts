/**
 * Безопасное чтение источников в `SourceItem[]`
 * (docs/architecture/system.md §2–3, §5; docs/architecture/contracts.md §2).
 *
 * Жёсткие правила:
 * - `file`, `glob`, `jsonl` не выходят за `DECIDE_ALLOWED_ROOT`: сначала
 *   лексическая проверка `..`, затем `realpathSync`, чтобы junction и symlink
 *   наружу не проскочили;
 * - `glob` всегда исключает `.git`, `node_modules`, `dist`, `build`, `.venv`,
 *   `*.lock` и бинарные файлы;
 * - `item_id` в результате уникальны: дубликаты получают суффикс `#2`.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import fg from "fast-glob";
import {
  sourceSchema,
  type FileSource,
  type FilesSource,
  type FromRunSource,
  type GlobSource,
  type JsonlFormat,
  type JsonlSource,
  type Projection,
  type Source,
  type TextSource,
} from "./schema.js";
import { MediaError, readMediaSource, type ContentPart } from "./media.js";
import type { HostLookup } from "./url.js";
import type { RunRecord, RunStore } from "./store.js";
import { INSPECT_MAX_CONTEXT, selectItemIds } from "./query.js";
import {
  computePrefilterTags,
  formatPrefilterTags,
  reasoningSummary,
  type PrefilterStep,
} from "./prefilter.js";

export type SourceErrorCode =
  | "path_outside_root"
  | "source_not_found"
  | "source_read_failed"
  | "invalid_source"
  | "invalid_mime_type"
  | "invalid_url"
  | "media_too_large"
  | "unsupported_source"
  | "run_not_found"
  | "source_item_missing"
  | "store_required";

export class SourceError extends Error {
  override readonly name = "SourceError";

  constructor(
    readonly code: SourceErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface SourceItem {
  id: string;
  content: string;
  /** Порядковый номер в источнике: нужен для `context_window`. */
  seqIndex: number;
  /** Путь к файлу и/или номер строки; `null` для inline-текста. */
  sourceRef: string | null;
  meta: Record<string, unknown>;
  /** Текст и/или медиа-части; для media — только пути и метаданные без base64. */
  parts: ContentPart[];
  /** SHA-256 текста (текстовые источники) или байт файла (media). */
  contentHash: string;
}

export interface SourceReadReport {
  warnings: string[];
  itemsSkipped: number;
}

export interface ReadSourceOptions {
  allowedRoot: string;
  /** Нужен для `from_run` и перезагрузки содержимого прошлых прогонов. */
  store?: RunStore;
  /** Переопределение проекции (например, `inspect` с `projection: "full"`). */
  projection?: Projection;
  /** Защита от бесконечной цепочки `from_run` → `from_run`. */
  depth?: number;
  /** Предохранитель размера медиафайла (байт); по умолчанию 100/50 MiB. */
  maxMediaBytes?: number;
  /** Подмена DNS-lookup для SSRF-проверки URL (тесты без сети). */
  lookupHost?: HostLookup;
  /** Сбор предупреждений и числа пропущенных элементов источника. */
  report?: SourceReadReport;
}

function pushWarning(report: SourceReadReport | undefined, message: string): void {
  report?.warnings.push(message);
}

function skipSourceItem(report: SourceReadReport | undefined, message: string): void {
  if (report === undefined) return;
  report.itemsSkipped += 1;
  report.warnings.push(message);
}

const MAX_SOURCE_DEPTH = 3;
const GLOB_MAX_FILES_DEFAULT = 500;
const BINARY_SNIFF_BYTES = 8 * 1024;

const BASE_IGNORE = [
  "**/.git/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/build/**",
  "**/.venv/**",
  "**/*.lock",
];

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function assertInside(root: string, candidate: string, what: string): void {
  if (!isInside(root, candidate)) {
    throw new SourceError(
      "path_outside_root",
      `${what} вне DECIDE_ALLOWED_ROOT: ${candidate} (корень ${root})`,
    );
  }
}

/**
 * Нормализует путь и проверяет, что он (вместе с раскрытыми ссылками) лежит
 * строго внутри `allowedRoot`. Относительные пути считаются от корня.
 */
export function resolveInsideRoot(
  inputPath: string,
  allowedRoot: string,
): string {
  const root = path.resolve(allowedRoot);
  const candidate = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(root, inputPath);

  assertInside(root, candidate, `Путь "${inputPath}"`);

  let realRoot: string;
  let realCandidate: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    throw new SourceError("source_not_found", `DECIDE_ALLOWED_ROOT не найден: ${root}`);
  }
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    throw new SourceError("source_not_found", `Файл не найден: ${inputPath}`);
  }
  assertInside(realRoot, realCandidate, `Путь "${inputPath}"`);
  return realCandidate;
}

/** Путь относительно корня с прямыми слэшами: годится в `item_id` и `source_ref`. */
export function relativeRef(allowedRoot: string, absolutePath: string): string {
  return path
    .relative(path.resolve(allowedRoot), absolutePath)
    .split(path.sep)
    .join("/");
}

function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function uniqueId(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let counter = 2;
  while (used.has(`${base}#${counter}`)) counter += 1;
  const id = `${base}#${counter}`;
  used.add(id);
  return id;
}

function readTextFile(absolutePath: string): string {
  let buffer: Buffer;
  try {
    buffer = readFileSync(absolutePath);
  } catch (error) {
    throw new SourceError(
      "source_read_failed",
      `Не удалось прочитать ${absolutePath}: ${(error as Error).message}`,
    );
  }
  if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    throw new SourceError(
      "source_read_failed",
      `Файл выглядит бинарным: ${absolutePath}`,
    );
  }
  return buffer.toString("utf8");
}

function tryReadTextFile(absolutePath: string): string | null {
  try {
    return readTextFile(absolutePath);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((part) => toText(part))
      .filter((part): part is string => part !== null && part.length > 0);
    return parts.length > 0 ? parts.join("\n") : null;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function truncate(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit - 1)}…` : collapsed;
}

// --- text -----------------------------------------------------------------

function readTextSource(source: TextSource): SourceItem[] {
  const used = new Set<string>();
  return source.items.map((item, index) => ({
    id: uniqueId(item.id, used),
    content: item.content,
    seqIndex: index,
    sourceRef: null,
    meta: { ...(item.meta ?? {}) },
    parts: [{ type: "text", text: item.content }],
    contentHash: hashContent(item.content),
  }));
}

// --- file -----------------------------------------------------------------

function readFileSource(
  source: FileSource,
  options: ReadSourceOptions,
): SourceItem[] {
  const absolute = resolveInsideRoot(source.path, options.allowedRoot);
  const ref = relativeRef(options.allowedRoot, absolute);
  const content = readTextFile(absolute);

  if (source.mode !== "lines") {
    return [
      {
        id: ref,
        content,
        seqIndex: 0,
        sourceRef: ref,
        meta: { path: ref, mode: "whole" },
        parts: [{ type: "text", text: content }],
        contentHash: hashContent(content),
      },
    ];
  }

  const used = new Set<string>();
  const items: SourceItem[] = [];
  const maxLines = source.max_lines ?? Number.POSITIVE_INFINITY;
  const lines = content.split(/\r?\n/);

  for (const [index, line] of lines.entries()) {
    if (items.length >= maxLines) break;
    if (line.trim().length === 0) continue;
    const lineNumber = index + 1;
    items.push({
      id: uniqueId(`${ref}#L${lineNumber}`, used),
      content: line,
      seqIndex: items.length,
      sourceRef: `${ref}#L${lineNumber}`,
      meta: { path: ref, line: lineNumber, mode: "lines" },
      parts: [{ type: "text", text: line }],
      contentHash: hashContent(line),
    });
  }
  return items;
}

// --- files ----------------------------------------------------------------

function readFilesSource(
  source: FilesSource,
  options: ReadSourceOptions,
): SourceItem[] {
  const root = path.resolve(options.allowedRoot);
  try {
    realpathSync(root);
  } catch {
    throw new SourceError("source_not_found", `DECIDE_ALLOWED_ROOT не найден: ${root}`);
  }
  const used = new Set<string>();
  const seenRefs = new Set<string>();
  const items: SourceItem[] = [];

  for (const inputPath of source.paths) {
    let absolute: string;
    try {
      absolute = resolveInsideRoot(inputPath, options.allowedRoot);
    } catch (error) {
      if (error instanceof SourceError && error.code === "path_outside_root") {
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      skipSourceItem(options.report, `files: пропущен ${inputPath}: ${reason}`);
      continue;
    }

    const ref = relativeRef(root, absolute);
    if (seenRefs.has(ref)) continue;
    seenRefs.add(ref);

    let content: string;
    try {
      content = readTextFile(absolute);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      skipSourceItem(options.report, `files: пропущен ${ref}: ${reason}`);
      continue;
    }

    items.push({
      id: uniqueId(ref, used),
      content,
      seqIndex: items.length,
      sourceRef: ref,
      meta: { path: ref, source: "files" },
      parts: [{ type: "text", text: content }],
      contentHash: hashContent(content),
    });
  }

  return items;
}

// --- glob -----------------------------------------------------------------

function normalizeGlobPattern(pattern: string): string {
  const normalized = pattern.split(path.sep).join("/");
  const segments = normalized.split("/");
  if (path.isAbsolute(pattern) || segments.includes("..")) {
    throw new SourceError(
      "path_outside_root",
      `Шаблон glob не может выходить за DECIDE_ALLOWED_ROOT: ${pattern}`,
    );
  }
  return normalized;
}

function baseIgnoreReason(relativePath: string): string {
  const normalized = relativePath.split(path.sep).join("/");
  const segments = normalized.split("/");
  if (segments.includes(".git")) return ".git";
  if (segments.includes("node_modules")) return "node_modules";
  if (segments.includes("dist")) return "dist";
  if (segments.includes("build")) return "build";
  if (segments.includes(".venv")) return ".venv";
  if (normalized.endsWith(".lock")) return "*.lock";
  return "BASE_IGNORE";
}

async function readGlobSource(
  source: GlobSource,
  options: ReadSourceOptions,
): Promise<SourceItem[]> {
  const root = path.resolve(options.allowedRoot);
  const realRoot = realpathSync(root);
  const pattern = normalizeGlobPattern(source.pattern);
  const maxFiles = source.max_files ?? GLOB_MAX_FILES_DEFAULT;
  const customIgnore = (source.ignore ?? []).map((pattern) =>
    pattern.split(path.sep).join("/"),
  );
  const globBase = {
    cwd: root,
    onlyFiles: true,
    followSymbolicLinks: false,
    unique: true,
    suppressErrors: true,
  } as const;
  const includeDefaultIgnored = source.include_default_ignored === true;

  const matches = await fg(pattern, {
    ...globBase,
    // dot-каталоги (.git, .venv) входят в BASE_IGNORE: включаем их только
    // при явном include_default_ignored, иначе они не должны всплывать.
    dot: includeDefaultIgnored,
    ignore: [
      ...(includeDefaultIgnored ? [] : BASE_IGNORE),
      ...customIgnore,
    ],
  });

  if (!includeDefaultIgnored) {
    // Отдельный проход без BASE_IGNORE нужен только для предупреждения:
    // видно, сколько файлов и из каких игнорируемых каталогов выпало, включая
    // dot-каталоги .git/.venv.
    const allMatches = await fg(pattern, {
      ...globBase,
      dot: true,
      ignore: customIgnore,
    });
    const visible = new Set(matches);
    const ignored = allMatches.filter((match) => !visible.has(match));
    if (ignored.length > 0) {
      const reasonCounts = new Map<string, number>();
      for (const match of ignored) {
        const reason = baseIgnoreReason(match);
        reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
      }
      const reasons = [...reasonCounts.entries()]
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .map(([reason, count]) => `${reason}: ${count}`)
        .join(", ");
      pushWarning(
        options.report,
        `glob: BASE_IGNORE исключил ${ignored.length} файл(ов) (${reasons}); ` +
          `используйте source type="files" или include_default_ignored=true, чтобы обработать их явно.`,
      );
    }
  }

  matches.sort((left, right) => left.localeCompare(right));

  const used = new Set<string>();
  const items: SourceItem[] = [];

  for (const match of matches) {
    if (items.length >= maxFiles) break;
    let absolute: string;
    try {
      absolute = realpathSync(path.resolve(root, match));
    } catch {
      continue;
    }
    // Ссылка наружу не должна просочиться даже как файл.
    if (!isInside(realRoot, absolute)) continue;
    const content = tryReadTextFile(absolute);
    if (content === null) continue;
    const ref = relativeRef(root, absolute);
    items.push({
      id: uniqueId(ref, used),
      content,
      seqIndex: items.length,
      sourceRef: ref,
      meta: { path: ref },
      parts: [{ type: "text", text: content }],
      contentHash: hashContent(content),
    });
  }

  return items;
}

// --- jsonl ----------------------------------------------------------------

interface SessionFields {
  stepId: string | null;
  role: string | null;
  request: string | null;
  response: string | null;
  toolName: string | null;
  argsText: string | null;
  status: string | null;
  error: string | null;
  reasoning: string | null;
  result: string | null;
}

function pickField(
  record: Record<string, unknown>,
  keys: readonly string[],
): unknown {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) return record[key];
  }
  return undefined;
}

function extractSessionFields(record: Record<string, unknown>): SessionFields {
  const message = asRecord(record["message"]);
  const tool = asRecord(record["tool"]);

  const role = toText(pickField(record, ["role", "speaker", "author"])) ??
    (message ? toText(message["role"]) : null);
  const content = toText(pickField(record, ["content"])) ??
    (message ? toText(message["content"]) : null);

  return {
    stepId: toText(pickField(record, ["step_id", "stepId", "id", "index"])),
    role,
    request: toText(pickField(record, ["request", "prompt", "query", "user"])),
    response: toText(pickField(record, ["response", "answer", "assistant"])) ?? content,
    toolName:
      toText(pickField(record, ["tool_name", "toolName", "tool"])) ??
      (tool ? toText(tool["name"]) : null),
    argsText: toText(
      pickField(record, ["arguments", "args", "tool_input", "tool_arguments"]),
    ),
    status: toText(pickField(record, ["status", "tool_status", "result_status"])),
    error: toText(pickField(record, ["error", "tool_error", "error_message"])),
    reasoning: toText(
      pickField(record, ["reasoning", "thinking", "thought", "reasoning_content"]),
    ),
    result: toText(pickField(record, ["result", "tool_output", "output", "observation"])),
  };
}

/** Компактный `skeleton` для длинных агентских сессий. */
function buildSkeleton(fields: SessionFields): string {
  const lines: string[] = [];
  if (fields.stepId !== null) lines.push(`step_id: ${fields.stepId}`);
  if (fields.role !== null) lines.push(`role: ${fields.role}`);
  if (fields.toolName !== null) lines.push(`tool: ${fields.toolName}`);
  if (fields.argsText !== null) {
    lines.push(`arguments: ${truncate(fields.argsText, 300)}`);
  }
  if (fields.status !== null) lines.push(`status: ${fields.status}`);
  if (fields.request !== null) lines.push(`request: ${truncate(fields.request, 200)}`);
  if (fields.response !== null) {
    lines.push(`response: ${truncate(fields.response, 200)}`);
  }
  if (fields.result !== null) lines.push(`result: ${truncate(fields.result, 200)}`);
  if (fields.error !== null) lines.push(`error: ${truncate(fields.error, 200)}`);
  if (fields.reasoning !== null) {
    const summary = reasoningSummary(fields.reasoning);
    lines.push(
      `reasoning: ${summary.toks} toks, ${summary.chars} chars; first: "${truncate(summary.first, 200)}"; last: "${truncate(summary.last, 200)}"; reversals: ${summary.reversals}`,
    );
  }
  return lines.join("\n");
}

// --- Pi v3 session JSONL ---------------------------------------------------

const IMAGE_OMITTED = "[image omitted]";
const DATA_IMAGE_RE =
  /data:image\/[a-zA-Z0-9.+-]+(?:;[a-zA-Z0-9=._-]+)*;base64,[A-Za-z0-9+/=]+/g;

function stripImageData(text: string): string {
  return text.replace(DATA_IMAGE_RE, IMAGE_OMITTED);
}

function sanitizePiValue(value: unknown): unknown {
  if (typeof value === "string") return stripImageData(value);
  if (Array.isArray(value)) return value.map((item) => sanitizePiValue(item));
  const record = asRecord(value);
  if (record === null) return value;
  if (record["type"] === "image" || record["type"] === "image_url") {
    return IMAGE_OMITTED;
  }
  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    sanitized[key] = sanitizePiValue(entry);
  }
  return sanitized;
}

interface PiToolCallBlock {
  id: string | null;
  name: string;
  arguments: unknown;
}

interface PiExtractedContent {
  text: string;
  thinking: string;
  toolCalls: PiToolCallBlock[];
}

function extractPiContent(content: unknown): PiExtractedContent {
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: PiToolCallBlock[] = [];

  const pushText = (value: unknown): void => {
    if (typeof value !== "string" || value.length === 0) return;
    const clean = stripImageData(value);
    if (clean.length > 0) textParts.push(clean);
  };
  const pushThinking = (value: unknown): void => {
    if (typeof value !== "string" || value.length === 0) return;
    const clean = stripImageData(value);
    if (clean.length > 0) thinkingParts.push(clean);
  };

  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      pushText(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const record = asRecord(value);
    if (record === null) return;
    const type = record["type"];

    if (type === "text") {
      pushText(record["text"]);
      return;
    }
    if (type === "thinking" || type === "reasoning") {
      pushThinking(record["thinking"] ?? record["text"] ?? record["reasoning"]);
      return;
    }
    if (type === "image" || type === "image_url") {
      textParts.push(IMAGE_OMITTED);
      return;
    }
    if (type === "toolCall" || type === "tool_call") {
      const name =
        toText(record["name"] ?? record["toolName"] ?? record["tool_name"]) ??
        "unknown";
      const id = toText(record["id"] ?? record["toolCallId"] ?? record["tool_call_id"]);
      toolCalls.push({
        id,
        name,
        arguments: record["arguments"] ?? record["args"] ?? record["input"] ?? {},
      });
      return;
    }
    if (type === "toolResult" || type === "tool_result") {
      if (record["content"] !== undefined) visit(record["content"]);
      if (record["text"] !== undefined) pushText(record["text"]);
      return;
    }
    if (typeof record["text"] === "string") {
      pushText(record["text"]);
      return;
    }
  };

  visit(content);
  return {
    text: textParts.filter((part) => part.length > 0).join("\n"),
    thinking: thinkingParts.filter((part) => part.length > 0).join("\n"),
    toolCalls,
  };
}

interface PiMessageEntry {
  lineNumber: number;
  record: Record<string, unknown>;
  message: Record<string, unknown>;
}

interface PiToolResultInfo {
  lineNumber: number;
  text: string;
  isError: boolean;
  toolName: string | null;
}

interface PiNormalizedStep {
  stepId: string;
  role: string;
  toolName: string | null;
  text: string;
  thinking: string;
  toolArgs: string | null;
  toolResult: string | null;
  isError: boolean;
  status: string | null;
  error: string | null;
  lineNumber: number;
}

function detectPiSessionV3(text: string): boolean {
  let inspected = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    if (inspected >= 200) break;
    inspected += 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const record = asRecord(parsed);
    if (record === null) continue;
    const type = record["type"];
    // Сильная подпись Pi v3 — вложенное message с role/content либо заголовок
    // сессии с версией/рабочей директорией. Отдельная служебная строка
    // (model_change и т.п.) сама по себе не должна переводить произвольный
    // generic JSONL в Pi-парсер.
    if (
      type === "session" &&
      (typeof record["version"] === "number" || typeof record["cwd"] === "string")
    ) {
      return true;
    }
    if (type === "message") {
      const message = asRecord(record["message"]);
      if (
        message !== null &&
        typeof message["role"] === "string" &&
        (Array.isArray(message["content"]) ||
          typeof message["content"] === "string" ||
          typeof message["toolCallId"] === "string" ||
          typeof message["toolName"] === "string" ||
          typeof message["isError"] === "boolean")
      ) {
        return true;
      }
    }
  }
  return false;
}

function parsePiSessionEntries(text: string): PiMessageEntry[] {
  const entries: PiMessageEntry[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const record = asRecord(parsed);
    if (record === null || record["type"] !== "message") continue;
    const message = asRecord(record["message"]);
    if (message === null) continue;
    entries.push({ lineNumber: index + 1, record, message });
  }
  return entries;
}

function piStepId(
  entry: PiMessageEntry,
  idField: string | undefined,
): string {
  if (idField !== undefined) {
    const fromRecord = toText(entry.record[idField]);
    if (fromRecord !== null) return fromRecord;
    const fromMessage = toText(entry.message[idField]);
    if (fromMessage !== null) return fromMessage;
  }
  const recordId = toText(entry.record["id"]);
  if (recordId !== null) return recordId;
  const messageId = toText(entry.message["id"]);
  if (messageId !== null) return messageId;
  return `line_${String(entry.lineNumber).padStart(4, "0")}`;
}

function serializePiToolArgs(calls: PiToolCallBlock[]): string | null {
  if (calls.length === 0) return null;
  if (calls.length === 1) {
    const raw = calls[0]?.arguments;
    if (typeof raw === "string") return stripImageData(raw);
    try {
      return JSON.stringify(sanitizePiValue(raw ?? {}));
    } catch {
      return String(raw);
    }
  }
  try {
    return JSON.stringify(
      calls.map((call) => ({
        tool: call.name,
        arguments: sanitizePiValue(call.arguments ?? {}),
      })),
    );
  } catch {
    return calls.map((call) => call.name).join("+");
  }
}

function buildPiSteps(
  entries: PiMessageEntry[],
  idField: string | undefined,
): PiNormalizedStep[] {
  const resultsByCallId = new Map<string, PiToolResultInfo>();
  for (const entry of entries) {
    if (toText(entry.message["role"]) !== "toolResult") continue;
    const callId =
      toText(entry.message["toolCallId"]) ??
      toText(entry.message["tool_call_id"]);
    if (callId === null) continue;
    const extracted = extractPiContent(entry.message["content"]);
    resultsByCallId.set(callId, {
      lineNumber: entry.lineNumber,
      text: extracted.text,
      isError: entry.message["isError"] === true,
      toolName:
        toText(entry.message["toolName"]) ?? toText(entry.message["tool_name"]),
    });
  }

  const consumedResultLines = new Set<number>();
  const steps: PiNormalizedStep[] = [];
  for (const entry of entries) {
    const role = toText(entry.message["role"]) ?? "unknown";
    const stepId = piStepId(entry, idField);

    if (role === "toolResult") {
      if (consumedResultLines.has(entry.lineNumber)) continue;
      const callId =
        toText(entry.message["toolCallId"]) ??
        toText(entry.message["tool_call_id"]);
      const result = callId === null ? undefined : resultsByCallId.get(callId);
      const extracted = extractPiContent(entry.message["content"]);
      const isError = entry.message["isError"] === true || result?.isError === true;
      const resultText = extracted.text.length > 0 ? extracted.text : result?.text ?? null;
      steps.push({
        stepId,
        role,
        toolName:
          toText(entry.message["toolName"]) ??
          toText(entry.message["tool_name"]) ??
          result?.toolName ??
          null,
        text: "",
        thinking: extracted.thinking,
        toolArgs: null,
        toolResult: resultText,
        isError,
        status: isError ? "error" : resultText !== null ? "ok" : null,
        error: isError ? (resultText ?? "tool_error") : null,
        lineNumber: entry.lineNumber,
      });
      continue;
    }

    const extracted = extractPiContent(entry.message["content"]);
    if (role === "assistant") {
      const resultInfos = extracted.toolCalls
        .map((call) => (call.id === null ? undefined : resultsByCallId.get(call.id)))
        .filter((result): result is PiToolResultInfo => result !== undefined);
      for (const result of resultInfos) consumedResultLines.add(result.lineNumber);
      const resultText = resultInfos
        .map((result) => result.text)
        .filter((text) => text.length > 0)
        .join("\n");
      const toolResult = resultText.length > 0 ? resultText : null;
      const isError = resultInfos.some((result) => result.isError);
      const toolName =
        extracted.toolCalls.length > 0
          ? extracted.toolCalls.map((call) => call.name).join("+")
          : null;
      steps.push({
        stepId,
        role,
        toolName,
        text: extracted.text,
        thinking: extracted.thinking,
        toolArgs: serializePiToolArgs(extracted.toolCalls),
        toolResult,
        isError,
        status: isError ? "error" : toolName !== null ? "ok" : null,
        error: isError ? (toolResult ?? "tool_error") : null,
        lineNumber: entry.lineNumber,
      });
      continue;
    }

    steps.push({
      stepId,
      role,
      toolName: null,
      text: extracted.text,
      thinking: extracted.thinking,
      toolArgs: null,
      toolResult: null,
      isError: false,
      status: null,
      error: null,
      lineNumber: entry.lineNumber,
    });
  }
  return steps;
}

function buildPiSkeleton(step: PiNormalizedStep): string {
  const lines = [`step_id: ${step.stepId}`, `role: ${step.role}`];
  if (step.toolName !== null) lines.push(`tool_name: ${step.toolName}`);
  if (step.text.length > 0) lines.push(`text: ${truncate(step.text, 300)}`);
  if (step.thinking.length > 0) {
    const summary = reasoningSummary(step.thinking);
    lines.push(
      `thinking: ${summary.toks} toks, ${summary.chars} chars; first: "${truncate(summary.first, 200)}"; last: "${truncate(summary.last, 200)}"; reversals: ${summary.reversals}`,
    );
  }
  if (step.toolArgs !== null) {
    lines.push(`tool_args: ${truncate(step.toolArgs, 300)}`);
  }
  if (step.toolResult !== null) {
    lines.push(`tool_result: ${truncate(step.toolResult, 300)}`);
  }
  lines.push(`is_error: ${step.isError}`);
  return lines.join("\n");
}

function piFullObject(step: PiNormalizedStep): Record<string, unknown> {
  return {
    step_id: step.stepId,
    role: step.role,
    tool_name: step.toolName,
    text: step.text,
    thinking: step.thinking,
    tool_args: step.toolArgs,
    tool_result: step.toolResult,
    is_error: step.isError,
  };
}

function readPiSessionV3Source(
  source: JsonlSource,
  options: ReadSourceOptions,
  ref: string,
  text: string,
  projection: Projection,
): SourceItem[] {
  const entries = parsePiSessionEntries(text);
  const steps = buildPiSteps(entries, source.id_field);
  const offset = source.offset ?? 0;
  const limit = source.limit ?? Number.POSITIVE_INFINITY;
  const end = Number.isFinite(limit) ? offset + limit : undefined;
  const selected = steps.slice(offset, end);
  const prefilterSteps: PrefilterStep[] = selected.map((step) => ({
    stepId: step.stepId,
    toolName: step.toolName,
    argsText: step.toolArgs,
    reasoning: step.thinking.length > 0 ? step.thinking : null,
    status: step.status,
    error: step.error,
    invalidJson: false,
  }));
  const tags = source.prefilter_tags
    ? computePrefilterTags(prefilterSteps)
    : null;

  const used = new Set<string>();
  return selected.map((step, index) => {
    let content: string;
    const normalized = piFullObject(step);
    if (projection === "skeleton") {
      content = buildPiSkeleton(step);
    } else if (projection === "full") {
      content = JSON.stringify(normalized, null, 2);
    } else {
      content = JSON.stringify(normalized);
    }
    const tagLine = tags?.[index] ? formatPrefilterTags(tags[index]) : null;
    if (tagLine !== null && projection === "skeleton") {
      content = `${content}\n${tagLine}`;
    }
    return {
      id: uniqueId(step.stepId, used),
      content,
      seqIndex: index,
      sourceRef: `${ref}#L${step.lineNumber}`,
      meta: {
        path: ref,
        line: step.lineNumber,
        projection,
        jsonlFormat: "pi_session_v3",
        role: step.role,
        stepId: step.stepId,
      },
      parts: [{ type: "text", text: content }],
      contentHash: hashContent(content),
    };
  });
}

interface JsonlRow {
  lineNumber: number;
  rawLine: string;
  record: Record<string, unknown> | null;
  fields: SessionFields;
  baseId: string;
  invalidJson: boolean;
}

function parseJsonlRows(source: JsonlSource, content?: string): JsonlRow[] {
  const absolutePath = source.path;
  const offset = source.offset ?? 0;
  const limit = source.limit ?? Number.POSITIVE_INFINITY;
  const text = content ?? readTextFile(absolutePath);
  const lines = text.split(/\r?\n/);
  const rows: JsonlRow[] = [];

  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1;
    if (line.trim().length === 0) continue;
    if (lineNumber <= offset) continue;
    if (rows.length >= limit) break;

    let parsed: unknown = null;
    let record: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(line);
      record = asRecord(parsed);
    } catch {
      parsed = null;
    }

    const fields = record === null
      ? {
          stepId: null,
          role: null,
          request: null,
          response: null,
          toolName: null,
          argsText: null,
          status: null,
          error: null,
          reasoning: null,
          result: null,
        }
      : extractSessionFields(record);

    const idValue =
      source.id_field !== undefined && record !== null
        ? toText(record[source.id_field])
        : null;

    rows.push({
      lineNumber,
      rawLine: line,
      record,
      fields,
      baseId: idValue ?? `line_${String(lineNumber).padStart(4, "0")}`,
      invalidJson: parsed === null,
    });
  }

  return rows;
}

function readJsonlSource(
  source: JsonlSource,
  options: ReadSourceOptions,
): SourceItem[] {
  const absolute = resolveInsideRoot(source.path, options.allowedRoot);
  const ref = relativeRef(options.allowedRoot, absolute);
  const projection = options.projection ?? source.projection ?? "raw";
  const text = readTextFile(absolute);
  const format: JsonlFormat =
    source.jsonl_format === "generic" || source.jsonl_format === "pi_session_v3"
      ? source.jsonl_format
      : detectPiSessionV3(text)
        ? "pi_session_v3"
        : "generic";
  if (format === "pi_session_v3") {
    return readPiSessionV3Source(source, options, ref, text, projection);
  }
  const rows = parseJsonlRows({ ...source, path: absolute }, text);

  const steps: PrefilterStep[] = rows.map((row) => ({
    stepId: row.fields.stepId,
    toolName: row.fields.toolName,
    argsText: row.fields.argsText,
    reasoning: row.fields.reasoning,
    status: row.fields.status,
    error: row.fields.error,
    invalidJson: row.invalidJson,
  }));
  const tags = source.prefilter_tags ? computePrefilterTags(steps) : null;

  const used = new Set<string>();
  return rows.map((row, index) => {
    let content: string;
    if (projection === "skeleton") {
      content = row.record === null
        ? row.rawLine
        : buildSkeleton(row.fields);
    } else if (projection === "full") {
      content = row.record === null
        ? row.rawLine
        : JSON.stringify(row.record, null, 2);
    } else {
      content = row.rawLine;
    }

    // Теги префильтра добавляются только в skeleton: `raw` остаётся исходной
    // строкой, а `full` — валидным JSON для повторного разбора.
    const tagLine = tags?.[index] ? formatPrefilterTags(tags[index]) : null;
    if (tagLine !== null && projection === "skeleton") {
      content = `${content}\n${tagLine}`;
    }

    return {
      id: uniqueId(row.baseId, used),
      content,
      seqIndex: index,
      sourceRef: `${ref}#L${row.lineNumber}`,
      meta: {
        path: ref,
        line: row.lineNumber,
        projection,
        jsonlFormat: "generic",
        invalidJson: row.invalidJson,
      },
      parts: [{ type: "text", text: content }],
      contentHash: hashContent(content),
    };
  });
}

// --- from_run -------------------------------------------------------------

function parseMeta(metaJson: string | null): Record<string, unknown> {
  if (metaJson === null) return {};
  try {
    const parsed: unknown = JSON.parse(metaJson);
    return asRecord(parsed) ?? {};
  } catch {
    return {};
  }
}

function mergeEpisodes(seqIndexes: number[]): number[][] {
  const sorted = [...new Set(seqIndexes)].sort((left, right) => left - right);
  const episodes: number[][] = [];
  let current: number[] = [];

  for (const seq of sorted) {
    const last = current.at(-1);
    if (last === undefined || seq === last + 1) {
      current.push(seq);
    } else {
      episodes.push(current);
      current = [seq];
    }
  }
  if (current.length > 0) episodes.push(current);
  return episodes;
}

export const TARGET_ITEM_MARKER_PREFIX = "=== TARGET ITEM [";
export const CONTEXT_ITEM_MARKER_PREFIX = "--- CONTEXT ";

/** Есть ли в тексте эпизода маркер целевого шага. */
export function hasTargetItemMarker(content: string): boolean {
  return (
    content.includes(TARGET_ITEM_MARKER_PREFIX) &&
    content.includes("(EVALUATE THIS ITEM) ===")
  );
}

/** Число заголовков эпизода: целевой шаг и соседи CONTEXT. */
export function countEpisodeMarkers(content: string): number {
  return content
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.startsWith(TARGET_ITEM_MARKER_PREFIX) ||
        line.startsWith(CONTEXT_ITEM_MARKER_PREFIX),
    ).length;
}

function formatEpisode(
  episode: SourceItem[],
  contentById: Map<string, string>,
  targetId: string,
): string {
  const target = episode.find((item) => item.id === targetId);
  return episode
    .map((item) => {
      const content = contentById.get(item.id);
      if (content === undefined) {
        throw new SourceError(
          "source_item_missing",
          `Не удалось перезагрузить элемент ${item.id} родительского прогона`,
        );
      }
      if (item.id === targetId) {
        return `${TARGET_ITEM_MARKER_PREFIX}${item.id}] (EVALUATE THIS ITEM) ===\n${content}`;
      }
      const side =
        target !== undefined && item.seqIndex < target.seqIndex ? "BEFORE" : "AFTER";
      return `${CONTEXT_ITEM_MARKER_PREFIX}${side} [${item.id}] ---\n${content}`;
    })
    .join("\n\n");
}

export interface LoadedRunContent {
  content: Map<string, string>;
  /**
   * `item_id`, у которых хэш перезагруженного текста не совпал с сохранённым:
   * источник изменился после прогона. Запрос при этом не падает.
   */
  changed: string[];
}

/**
 * Перечитать содержимое элементов прошлого прогона из его `source_json`.
 * Проекция переопределяет исходную (например, `full` на Этапе 2).
 *
 * При перезагрузке в исходной проекции сверяем SHA-256 с `content_hash`
 * прогона и возвращаем изменившиеся элементы отдельно: `from_run` пишет флаг
 * в `meta`, `inspect` — предупреждение.
 */
export async function loadRunContent(
  run: RunRecord,
  itemIds: string[],
  projection: Projection | undefined,
  options: {
    allowedRoot: string;
    store?: RunStore;
    depth?: number;
    lookupHost?: HostLookup;
  },
): Promise<LoadedRunContent> {
  let rawSource: unknown;
  try {
    rawSource = JSON.parse(run.sourceJson);
  } catch {
    throw new SourceError("invalid_source", `source_json прогона ${run.runId} не JSON`);
  }
  const parsed = sourceSchema.safeParse(rawSource);
  if (!parsed.success) {
    throw new SourceError(
      "invalid_source",
      `source_json прогона ${run.runId} не соответствует контракту`,
    );
  }

  const items = await readSource(parsed.data, {
    allowedRoot: options.allowedRoot,
    store: options.store,
    projection,
    depth: options.depth,
    lookupHost: options.lookupHost,
  });

  const storedHashes = new Map<string, string>();
  if (options.store !== undefined) {
    for (const item of options.store.listItems(run.runId)) {
      storedHashes.set(item.itemId, item.contentHash);
    }
  }
  // Смена проекции законно меняет текст, поэтому хэш сверяем только тогда,
  // когда перезагрузка идёт в исходной проекции источника.
  const compareHashes = projection === undefined && storedHashes.size > 0;

  const wanted = new Set(itemIds);
  const content = new Map<string, string>();
  const changed: string[] = [];
  for (const item of items) {
    if (!wanted.has(item.id)) continue;
    content.set(item.id, item.content);
    if (compareHashes) {
      const stored = storedHashes.get(item.id);
      const currentHash = item.contentHash ?? hashContent(item.content);
      if (stored !== undefined && stored !== currentHash) {
        changed.push(item.id);
      }
    }
  }
  return { content, changed };
}

async function readFromRunSource(
  source: FromRunSource,
  options: ReadSourceOptions,
): Promise<SourceItem[]> {
  const store = options.store;
  if (store === undefined) {
    throw new SourceError(
      "store_required",
      "Источник from_run требует хранилище прогонов",
    );
  }
  const depth = options.depth ?? 0;
  if (depth >= MAX_SOURCE_DEPTH) {
    throw new SourceError(
      "invalid_source",
      `Слишком глубокая цепочка from_run: ${source.run_id}`,
    );
  }

  const parent = store.getRun(source.run_id);
  if (parent === null) {
    throw new SourceError("run_not_found", `Прогон не найден: ${source.run_id}`);
  }

  const targetIds = selectItemIds(store, source.run_id, {
    where: source.where,
    limit: source.limit,
  });
  if (targetIds.length === 0) return [];

  const parentItems = store.listItems(source.run_id);
  const byId = new Map(parentItems.map((item) => [item.itemId, item]));
  const targets = targetIds.map((id) => {
    const item = byId.get(id);
    if (item === undefined) {
      throw new SourceError(
        "source_item_missing",
        `Элемент ${id} не найден в прогоне ${source.run_id}`,
      );
    }
    return item;
  });

  // Тот же потолок окна, что у inspect: crafted-запрос не раздувает эпизод.
  const window = Math.min(source.context_window ?? 0, INSPECT_MAX_CONTEXT);
  const seqIndexes: number[] = [];
  for (const target of targets) {
    for (let seq = target.seqIndex - window; seq <= target.seqIndex + window; seq += 1) {
      seqIndexes.push(seq);
    }
  }
  const episodes = mergeEpisodes(seqIndexes).map((seqs) => ({
    seqs,
    items: parentItems
      .filter((item) => seqs.includes(item.seqIndex))
      .map<SourceItem>((item) => ({
        id: item.itemId,
        content: "",
        seqIndex: item.seqIndex,
        sourceRef: item.sourceRef,
        meta: parseMeta(item.metaJson),
        parts: [],
        contentHash: "",
      })),
  }));
  const allEpisodeIds = new Set(
    episodes.flatMap((episode) => episode.items.map((item) => item.id)),
  );

  const loaded = await loadRunContent(
    parent,
    [...allEpisodeIds],
    source.projection ?? options.projection,
    {
      allowedRoot: options.allowedRoot,
      store,
      depth: depth + 1,
      lookupHost: options.lookupHost,
    },
  );
  const contentById = loaded.content;
  const changedIds = new Set(loaded.changed);

  // Вопросы вешаются только на целевые item_id, поэтому на каждый таргет
  // отдаётся свой элемент с текстом всего эпизода (соседи — только контекст).
  return targets.map((target) => {
    const episode = episodes.find((candidate) =>
      candidate.seqs.includes(target.seqIndex),
    );
    const items = episode?.items ?? [];
    const episodeContent = formatEpisode(items, contentById, target.itemId);
    return {
      id: target.itemId,
      content: episodeContent,
      seqIndex: target.seqIndex,
      sourceRef: target.sourceRef,
      meta: {
        ...parseMeta(target.metaJson),
        from_run: source.run_id,
        episode: items.map((item) => item.id),
        target: true,
        /** Исходный текст цели изменился после родительского прогона. */
        sourceChanged: changedIds.has(target.itemId),
        episodeChanged: items.some((item) => changedIds.has(item.id)),
      },
      parts: [{ type: "text", text: episodeContent }],
      contentHash: hashContent(episodeContent),
    };
  });
}

/**
 * Читает источник целиком. Для `from_run` нужен `store`; для остальных типов
 * хранилище не требуется.
 */
export async function readSource(
  source: Source,
  options: ReadSourceOptions,
): Promise<SourceItem[]> {
  switch (source.type) {
    case "text":
      return readTextSource(source);
    case "file":
      return readFileSource(source, options);
    case "files":
      return readFilesSource(source, options);
    case "glob":
      return readGlobSource(source, options);
    case "jsonl":
      return readJsonlSource(source, options);
    case "from_run":
      return readFromRunSource(source, options);
    case "media":
      try {
        return await readMediaSource(source, options);
      } catch (error) {
        if (error instanceof MediaError) {
          throw new SourceError(error.code as SourceErrorCode, error.message);
        }
        throw error;
      }
  }
}
