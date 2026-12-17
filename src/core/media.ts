/**
 * Медиа-источник: MIME по magic bytes + расширению, `ContentPart[]`
 * (только пути/метаданные/`contentHash`, без base64 и байтов), лимиты размера
 * до кодирования/загрузки, метаданные длительности (`ffprobe`) и числа страниц PDF.
 *
 * Источник правды: docs/architecture/contracts.md §2; факты Step 0 —
 * docs/verification/step0-gemini-d2-2026-12-16.md.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import {
  mediaOptionIssues,
  type MediaInputPart,
  type MediaKind,
  type MediaResolution,
  type MediaSource,
  type PdfLayer,
  type VideoLayer,
} from "./schema.js";
import {
  UrlValidationError,
  isYouTubeUrl,
  validateRemoteUrl,
  type HostLookup,
} from "./url.js";

// --- ContentPart (contracts.md §2) ------------------------------------------

export interface TextPart {
  type: "text";
  text: string;
}

export interface ImagePart {
  type: "image";
  /** Путь относительно DECIDE_ALLOWED_ROOT (прямые слэши); отсутствует у URL-части. */
  path?: string;
  /** Публичный HTTPS URL; взаимоисключающе с path. */
  url?: string;
  mimeType: string;
  /** Размер локального файла; у URL-части неизвестен. */
  bytes?: number;
  resolution?: MediaResolution;
  /** SHA-256 байт файла (или SHA-256 URL для удалённой части). */
  contentHash: string;
  durationSec?: number;
}

export interface AudioPart {
  type: "audio";
  path?: string;
  url?: string;
  mimeType: string;
  bytes?: number;
  sampleRate?: number;
  channels?: number;
  contentHash: string;
  durationSec?: number;
}

export interface VideoPart {
  type: "video";
  path?: string;
  url?: string;
  mimeType: string;
  bytes?: number;
  resolution?: MediaResolution;
  fps?: number;
  /** Legacy-алиас `content_layers`; нормализатор заполняет оба поля. */
  layers?: VideoLayer[];
  content_layers?: VideoLayer[];
  start_offset?: string;
  end_offset?: string;
  contentHash: string;
  durationSec?: number;
}

export interface PdfPart {
  type: "pdf";
  path?: string;
  url?: string;
  mimeType: string;
  bytes?: number;
  resolution?: MediaResolution;
  /** Legacy-алиас `content_layers`; нормализатор заполняет оба поля. */
  layers?: PdfLayer[];
  content_layers?: PdfLayer[];
  pages?: { start?: number; end?: number };
  page_options?: {
    content_layers?: PdfLayer[];
    start_page?: number;
    end_page?: number;
  };
  contentHash: string;
  pageCount?: number;
}

export type ContentPart =
  | TextPart
  | ImagePart
  | AudioPart
  | VideoPart
  | PdfPart;

/**
 * Склеивает только текстовые части `ContentPart[]` в строку state.
 * Одна текстовая часть возвращается как есть; несколько — через `\n\n`.
 * Медиа-части пропускаются: адаптер получает их отдельными элементами.
 */
export function joinTextParts(parts: ContentPart[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    if (part.type === "text") texts.push(part.text);
  }
  return texts.join("\n\n");
}

/** `true` для любой не-текстовой части (изображение, аудио, видео, PDF). */
export function isMediaPart(part: ContentPart): boolean {
  return part.type !== "text";
}

// --- Ошибки -----------------------------------------------------------------

export type MediaErrorCode =
  | "invalid_mime_type"
  | "invalid_url"
  | "media_too_large"
  | "invalid_source"
  | "path_outside_root"
  | "source_not_found"
  | "source_read_failed";

export class MediaError extends Error {
  override readonly name = "MediaError";

  constructor(
    readonly code: MediaErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// --- Лимиты -----------------------------------------------------------------

export const MAX_MEDIA_BYTES_DEFAULT = 100 * 1024 * 1024;
export const MAX_PDF_BYTES_DEFAULT = 50 * 1024 * 1024;
const HEADER_BYTES = 4096;
const FFPROBE_TIMEOUT_MS = 5000;

export interface ReadMediaSourceOptions {
  allowedRoot: string;
  /** Переопределение лимита байтов (тесты и предохранитель). */
  maxMediaBytes?: number;
  /** Подмена DNS-lookup для SSRF-проверки URL (тесты без сети). */
  lookupHost?: HostLookup;
}

// --- Безопасность путей -----------------------------------------------------

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function resolveMediaPath(inputPath: string, allowedRoot: string): string {
  const root = path.resolve(allowedRoot);
  const candidate = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(root, inputPath);

  if (!isInside(root, candidate)) {
    throw new MediaError(
      "path_outside_root",
      `Путь "${inputPath}" вне DECIDE_ALLOWED_ROOT: ${candidate} (корень ${root})`,
    );
  }

  let realRoot: string;
  let realCandidate: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    throw new MediaError(
      "source_not_found",
      `DECIDE_ALLOWED_ROOT не найден: ${root}`,
    );
  }
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    throw new MediaError("source_not_found", `Файл не найден: ${inputPath}`);
  }
  if (!isInside(realRoot, realCandidate)) {
    throw new MediaError(
      "path_outside_root",
      `Путь "${inputPath}" вне DECIDE_ALLOWED_ROOT: ${realCandidate} (корень ${realRoot})`,
    );
  }
  return realCandidate;
}

function relativeMediaRef(allowedRoot: string, absolutePath: string): string {
  return path
    .relative(path.resolve(allowedRoot), absolutePath)
    .split(path.sep)
    .join("/");
}

// --- MIME по magic bytes ----------------------------------------------------

interface DetectedMedia {
  kind: MediaKind;
  mimeType: string;
  extensions: string[];
}

function ascii(buffer: Buffer, start: number, end: number): string {
  return buffer.toString("latin1", start, end);
}

function startsWithBytes(buffer: Buffer, bytes: readonly number[]): boolean {
  if (buffer.length < bytes.length) return false;
  for (let index = 0; index < bytes.length; index += 1) {
    if (buffer[index] !== bytes[index]) return false;
  }
  return true;
}

function startsWithAscii(buffer: Buffer, text: string): boolean {
  return buffer.length >= text.length && ascii(buffer, 0, text.length) === text;
}

function ftypBrands(buffer: Buffer): string[] | null {
  if (buffer.length < 12) return null;
  if (ascii(buffer, 4, 8) !== "ftyp") return null;
  const declared = buffer.readUInt32BE(0);
  const boxSize =
    declared >= 16 ? Math.min(declared, buffer.length) : buffer.length;
  const brands: string[] = [];
  const major = ascii(buffer, 8, 12);
  brands.push(major);
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    brands.push(ascii(buffer, offset, offset + 4));
  }
  return brands;
}

const HEIC_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "hevm",
  "hevs",
]);
const HEIF_BRANDS = new Set(["mif1", "msf1", "heif"]);
const M4A_BRANDS = new Set(["M4A ", "M4B ", "F4A ", "F4B ", "M4P ", "M4R "]);
const MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "iso7",
  "iso8",
  "iso9",
  "mp41",
  "mp42",
  "mp71",
  "avc1",
  "av01",
  "dash",
  "msdh",
  "msnv",
  "ndas",
  "ndsc",
  "ndsh",
  "ndsm",
  "ndss",
  "ndxc",
  "ndxh",
  "ndxm",
  "ndxp",
  "ndxs",
  "F4V ",
  "M4V ",
  "m4v ",
]);

function detectFtyp(buffer: Buffer): DetectedMedia | null {
  const brands = ftypBrands(buffer);
  if (brands === null) return null;
  const major = brands[0] ?? "";
  const anyHeic = brands.some((brand) => HEIC_BRANDS.has(brand));
  if (anyHeic) {
    return {
      kind: "image",
      mimeType: "image/heic",
      extensions: ["heic", "heix", "heif"],
    };
  }
  if (brands.some((brand) => HEIF_BRANDS.has(brand))) {
    return {
      kind: "image",
      mimeType: "image/heif",
      extensions: ["heif", "hif"],
    };
  }
  if (M4A_BRANDS.has(major)) {
    return {
      kind: "audio",
      mimeType: "audio/mp4",
      extensions: ["m4a", "m4b", "mp4"],
    };
  }
  if (major === "qt  ") {
    return { kind: "video", mimeType: "video/quicktime", extensions: ["mov"] };
  }
  if (major.startsWith("3gp") || major.startsWith("3g2") || major.startsWith("3ge")) {
    return {
      kind: "video",
      mimeType: "video/3gpp",
      extensions: ["3gp", "3g2"],
    };
  }
  if (MP4_BRANDS.has(major) || brands.some((brand) => MP4_BRANDS.has(brand))) {
    return { kind: "video", mimeType: "video/mp4", extensions: ["mp4"] };
  }
  // Неизвестный, но валидный ftyp-бренд трактуем как MP4-совместимый контейнер.
  return { kind: "video", mimeType: "video/mp4", extensions: ["mp4"] };
}

function looksLikeMp3(buffer: Buffer): boolean {
  if (buffer.length < 2) return false;
  if (startsWithAscii(buffer, "ID3")) return true;
  if (buffer.length < 4) return false;
  if (buffer[0] !== 0xff || (buffer[1] & 0xe0) !== 0xe0) return false;
  const version = (buffer[1] >> 3) & 0x03;
  const layer = (buffer[1] >> 1) & 0x03;
  if (version === 1 || layer === 0) return false;
  const bitrateIndex = (buffer[2] >> 4) & 0x0f;
  const sampleRateIndex = (buffer[2] >> 2) & 0x03;
  return bitrateIndex !== 0x0f && bitrateIndex !== 0 && sampleRateIndex !== 0x03;
}

function looksLikeAacAdts(buffer: Buffer): boolean {
  return buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0;
}

const ASF_GUID = [
  0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa,
  0x00, 0x62, 0xce, 0x6c,
];

function detectMime(buffer: Buffer): DetectedMedia | null {
  if (buffer.length === 0) return null;

  // Изображения
  if (
    startsWithBytes(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  ) {
    return { kind: "image", mimeType: "image/png", extensions: ["png"] };
  }
  if (startsWithBytes(buffer, [0xff, 0xd8, 0xff])) {
    return {
      kind: "image",
      mimeType: "image/jpeg",
      extensions: ["jpg", "jpeg", "jpe"],
    };
  }
  if (startsWithAscii(buffer, "GIF87a") || startsWithAscii(buffer, "GIF89a")) {
    return { kind: "image", mimeType: "image/gif", extensions: ["gif"] };
  }
  if (startsWithBytes(buffer, [0x49, 0x49, 0x2a, 0x00]) || startsWithBytes(buffer, [0x4d, 0x4d, 0x00, 0x2a])) {
    return {
      kind: "image",
      mimeType: "image/tiff",
      extensions: ["tif", "tiff"],
    };
  }
  if (startsWithAscii(buffer, "BM")) {
    return { kind: "image", mimeType: "image/bmp", extensions: ["bmp"] };
  }

  // PDF
  if (startsWithAscii(buffer, "%PDF-")) {
    return { kind: "pdf", mimeType: "application/pdf", extensions: ["pdf"] };
  }

  // RIFF-контейнеры: WAV / WebP / AVI
  if (buffer.length >= 12 && ascii(buffer, 0, 4) === "RIFF") {
    const form = ascii(buffer, 8, 12);
    if (form === "WAVE") {
      return { kind: "audio", mimeType: "audio/wav", extensions: ["wav"] };
    }
    if (form === "WEBP") {
      return { kind: "image", mimeType: "image/webp", extensions: ["webp"] };
    }
    if (form === "AVI ") {
      return {
        kind: "video",
        mimeType: "video/x-msvideo",
        extensions: ["avi"],
      };
    }
  }

  // AIFF / AIFC
  if (buffer.length >= 12 && ascii(buffer, 0, 4) === "FORM") {
    const form = ascii(buffer, 8, 12);
    if (form === "AIFF" || form === "AIFC") {
      return {
        kind: "audio",
        mimeType: "audio/aiff",
        extensions: ["aiff", "aif", "aifc"],
      };
    }
  }

  // FLAC
  if (startsWithAscii(buffer, "fLaC")) {
    return { kind: "audio", mimeType: "audio/flac", extensions: ["flac"] };
  }

  // OGG / Opus
  if (startsWithAscii(buffer, "OggS")) {
    return {
      kind: "audio",
      mimeType: "audio/ogg",
      extensions: ["ogg", "oga", "opus"],
    };
  }

  // MP3 / AAC
  if (looksLikeMp3(buffer)) {
    return { kind: "audio", mimeType: "audio/mpeg", extensions: ["mp3"] };
  }
  if (looksLikeAacAdts(buffer)) {
    return { kind: "audio", mimeType: "audio/aac", extensions: ["aac"] };
  }

  // ISO BMFF (HEIC/HEIF/M4A/MP4/MOV/3GPP)
  const ftyp = detectFtyp(buffer);
  if (ftyp !== null) return ftyp;

  // ASF / WMV
  if (startsWithBytes(buffer, ASF_GUID)) {
    return {
      kind: "video",
      mimeType: "video/x-ms-wmv",
      extensions: ["wmv", "asf"],
    };
  }

  // FLV
  if (
    buffer.length >= 4 &&
    startsWithAscii(buffer, "FLV") &&
    buffer[3] === 0x01
  ) {
    return { kind: "video", mimeType: "video/x-flv", extensions: ["flv"] };
  }

  // MPEG-PS / MPEG video sequence
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x00 &&
    buffer[1] === 0x00 &&
    buffer[2] === 0x01 &&
    (buffer[3] === 0xba || buffer[3] === 0xb3)
  ) {
    return {
      kind: "video",
      mimeType: "video/mpeg",
      extensions: ["mpeg", "mpg", "mpe"],
    };
  }

  // WebM / Matroska (EBML)
  if (startsWithBytes(buffer, [0x1a, 0x45, 0xdf, 0xa3])) {
    return { kind: "video", mimeType: "video/webm", extensions: ["webm"] };
  }

  return null;
}

/**
 * Определяет вид и MIME по magic bytes. Расширение — вторичная проверка
 * согласованности: известное несовпадающее расширение отклоняется.
 */
export function detectMediaMime(
  buffer: Buffer,
  filePath?: string,
): { kind: MediaKind; mimeType: string } {
  let detected: DetectedMedia | null = detectMime(buffer);
  if (detected === null && filePath !== undefined) {
    const extension = path.extname(filePath).toLowerCase();
    if (extension === ".l16" || extension === ".pcm") {
      detected = {
        kind: "audio",
        mimeType: "audio/l16",
        extensions: ["l16", "pcm"],
      };
    }
  }
  if (detected === null) {
    const reason = buffer.length === 0 ? "файл пуст" : "неизвестная сигнатура";
    throw new MediaError(
      "invalid_mime_type",
      `Неподдерживаемый MIME (${reason}): ${filePath ?? "файл"}`,
    );
  }
  if (filePath !== undefined) {
    const extension = path.extname(filePath).toLowerCase().replace(/^\./, "");
    if (extension.length > 0 && !detected.extensions.includes(extension)) {
      throw new MediaError(
        "invalid_mime_type",
        `Расширение .${extension} не соответствует MIME ${detected.mimeType}: ${filePath}`,
      );
    }
  }
  return { kind: detected.kind, mimeType: detected.mimeType };
}

// --- Метаданные -------------------------------------------------------------

/** Длительность медиа через ffprobe; null, если ffprobe недоступен или не смог. */
export function probeDurationSec(absolutePath: string): number | null {
  try {
    const result = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        absolutePath,
      ],
      {
        encoding: "utf8",
        timeout: FFPROBE_TIMEOUT_MS,
        windowsHide: true,
      },
    );
    if (result.error !== undefined || result.status !== 0) return null;
    const firstLine = String(result.stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (firstLine === undefined) return null;
    const value = Number.parseFloat(firstLine);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

/** Число страниц PDF по вхождениям `/Type /Page` (не `/Pages`); минимум 1. */
export function countPdfPages(buffer: Buffer): number {
  const text = buffer.toString("latin1");
  const matches = text.match(/\/Type\s*\/Page(?!s)/g);
  return matches !== null && matches.length > 0 ? matches.length : 1;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function describeMedia(
  kind: MediaKind,
  mimeType: string,
  bytes: number | undefined,
  options: {
    url?: string;
    resolution?: MediaResolution;
    fps?: number;
    layers?: VideoLayer[] | PdfLayer[];
    pages?: { start?: number; end?: number };
    page_options?: {
      content_layers?: PdfLayer[];
      start_page?: number;
      end_page?: number;
    };
    start_offset?: string;
    end_offset?: string;
    sample_rate?: number;
    channels?: number;
    durationSec?: number | null;
    pageCount?: number;
  },
): string {
  const tokens = ["[media", mimeType];
  if (bytes !== undefined) tokens.push(formatBytes(bytes));
  if (options.url !== undefined) tokens.push("url");
  if (options.resolution !== undefined) tokens.push(options.resolution);
  if (options.fps !== undefined) tokens.push(`fps=${options.fps}`);
  if (options.layers !== undefined) {
    tokens.push(`layers=${options.layers.join("+")}`);
  }
  if (options.pages !== undefined) {
    tokens.push(
      `pages=${options.pages.start ?? 1}-${options.pages.end ?? ""}`,
    );
  }
  if (options.page_options?.content_layers !== undefined) {
    tokens.push(`page_layers=${options.page_options.content_layers.join("+")}`);
  }
  if (options.start_offset !== undefined) {
    tokens.push(`start=${options.start_offset}`);
  }
  if (options.end_offset !== undefined) tokens.push(`end=${options.end_offset}`);
  if (options.sample_rate !== undefined) {
    tokens.push(`rate=${options.sample_rate}`);
  }
  if (options.channels !== undefined) {
    tokens.push(`channels=${options.channels}`);
  }
  if (
    (kind === "audio" || kind === "video") &&
    options.durationSec !== undefined &&
    options.durationSec !== null
  ) {
    tokens.push(`${options.durationSec.toFixed(2)}s`);
  }
  if (kind === "pdf" && options.pageCount !== undefined) {
    tokens.push(`pageCount=${options.pageCount}`);
  }
  return `${tokens.join(" ")}]`;
}

function readHeader(absolutePath: string, size: number): Buffer {
  const length = Math.min(HEADER_BYTES, Math.max(0, size));
  const buffer = Buffer.alloc(length);
  if (length === 0) return buffer;
  let fd: number;
  try {
    fd = openSync(absolutePath, "r");
  } catch (error) {
    throw new MediaError(
      "source_read_failed",
      `Не удалось открыть ${absolutePath}: ${(error as Error).message}`,
    );
  }
  try {
    readSync(fd, buffer, 0, length, 0);
  } catch (error) {
    throw new MediaError(
      "source_read_failed",
      `Не удалось прочитать ${absolutePath}: ${(error as Error).message}`,
    );
  } finally {
    closeSync(fd);
  }
  return buffer;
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

interface MediaSourceItem {
  id: string;
  content: string;
  seqIndex: number;
  sourceRef: string | null;
  meta: Record<string, unknown>;
  parts: ContentPart[];
  contentHash: string;
}

interface MediaPartOptions {
  resolution?: MediaResolution;
  fps?: number;
  layers?: VideoLayer[] | PdfLayer[];
  content_layers?: VideoLayer[] | PdfLayer[];
  pages?: { start?: number; end?: number };
  page_options?: {
    content_layers?: PdfLayer[];
    start_page?: number;
    end_page?: number;
  };
  start_offset?: string;
  end_offset?: string;
  sample_rate?: number;
  channels?: number;
}

function optionsFromSource(source: MediaSource): MediaPartOptions {
  return {
    ...(source.resolution !== undefined ? { resolution: source.resolution } : {}),
    ...(source.fps !== undefined ? { fps: source.fps } : {}),
    ...(source.layers !== undefined ? { layers: source.layers } : {}),
    ...(source.content_layers !== undefined
      ? { content_layers: source.content_layers }
      : {}),
    ...(source.pages !== undefined ? { pages: source.pages } : {}),
    ...(source.page_options !== undefined
      ? { page_options: source.page_options }
      : {}),
    ...(source.start_offset !== undefined
      ? { start_offset: source.start_offset }
      : {}),
    ...(source.end_offset !== undefined ? { end_offset: source.end_offset } : {}),
    ...(source.sample_rate !== undefined
      ? { sample_rate: source.sample_rate }
      : {}),
    ...(source.channels !== undefined ? { channels: source.channels } : {}),
  };
}

function optionsFromPart(part: MediaInputPart): MediaPartOptions {
  if (part.type === "text") return {};
  return {
    ...(part.type !== "audio" && part.resolution !== undefined
      ? { resolution: part.resolution }
      : {}),
    ...(part.type === "video" && part.fps !== undefined ? { fps: part.fps } : {}),
    ...("layers" in part && part.layers !== undefined
      ? { layers: part.layers }
      : {}),
    ...("content_layers" in part && part.content_layers !== undefined
      ? { content_layers: part.content_layers }
      : {}),
    ...(part.type === "pdf" && part.pages !== undefined
      ? { pages: part.pages }
      : {}),
    ...(part.type === "pdf" && part.page_options !== undefined
      ? { page_options: part.page_options }
      : {}),
    ...(part.type === "video" && part.start_offset !== undefined
      ? { start_offset: part.start_offset }
      : {}),
    ...(part.type === "video" && part.end_offset !== undefined
      ? { end_offset: part.end_offset }
      : {}),
    ...(part.type === "audio" && part.sample_rate !== undefined
      ? { sample_rate: part.sample_rate }
      : {}),
    ...(part.type === "audio" && part.channels !== undefined
      ? { channels: part.channels }
      : {}),
  };
}

function effectiveVideoLayers(options: MediaPartOptions): VideoLayer[] | undefined {
  return (
    (options.content_layers as VideoLayer[] | undefined) ??
    (options.layers as VideoLayer[] | undefined)
  );
}

function effectivePdfLayers(options: MediaPartOptions): PdfLayer[] | undefined {
  return (
    (options.content_layers as PdfLayer[] | undefined) ??
    (options.layers as PdfLayer[] | undefined) ??
    options.page_options?.content_layers
  );
}

function effectivePdfPages(
  options: MediaPartOptions,
): { start?: number; end?: number } | undefined {
  if (options.pages !== undefined) return options.pages;
  const start = options.page_options?.start_page;
  const end = options.page_options?.end_page;
  if (start === undefined && end === undefined) return undefined;
  return { ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) };
}

function normalizedPdfPageOptions(
  options: MediaPartOptions,
): PdfPart["page_options"] | undefined {
  const layers = effectivePdfLayers(options);
  const pages = effectivePdfPages(options);
  if (layers === undefined && pages === undefined) return undefined;
  const pageOptions: NonNullable<PdfPart["page_options"]> = {};
  if (layers !== undefined) pageOptions.content_layers = [...layers];
  if (pages?.start !== undefined) pageOptions.start_page = pages.start;
  if (pages?.end !== undefined) pageOptions.end_page = pages.end;
  return pageOptions;
}

function processMediaPath(
  inputPath: string,
  expectedKind: MediaKind | undefined,
  options: MediaPartOptions,
  readOptions: ReadMediaSourceOptions,
  seqIndex: number,
  used: Set<string>,
): MediaSourceItem {
  const absolute = resolveMediaPath(inputPath, readOptions.allowedRoot);

  let size: number;
  try {
    const stat = statSync(absolute);
    if (!stat.isFile()) {
      throw new MediaError("invalid_source", `Не файл: ${inputPath}`);
    }
    size = stat.size;
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw new MediaError("source_not_found", `Файл не найден: ${inputPath}`);
  }

  const header = readHeader(absolute, size);
  const detected = detectMediaMime(header, inputPath);
  if (expectedKind !== undefined && expectedKind !== detected.kind) {
    throw new MediaError(
      "invalid_mime_type",
      `kind=${expectedKind} не совпадает с фактическим видом ${detected.kind} (${detected.mimeType}): ${inputPath}`,
    );
  }
  const kind = detected.kind;
  const mimeType = detected.mimeType;

  for (const issue of mediaOptionIssues(kind, options)) {
    throw new MediaError("invalid_source", issue.message);
  }

  const defaultLimit =
    kind === "pdf" ? MAX_PDF_BYTES_DEFAULT : MAX_MEDIA_BYTES_DEFAULT;
  const limit = readOptions.maxMediaBytes ?? defaultLimit;
  if (size > limit) {
    throw new MediaError(
      "media_too_large",
      `Файл ${inputPath} (${size} байт) превышает лимит ${limit} байт для ${kind}`,
    );
  }

  let buffer: Buffer;
  try {
    buffer = readFileSync(absolute);
  } catch (error) {
    throw new MediaError(
      "source_read_failed",
      `Не удалось прочитать ${absolute}: ${(error as Error).message}`,
    );
  }

  const bytes = buffer.length;
  const contentHash = createHash("sha256").update(buffer).digest("hex");
  const ref = relativeMediaRef(readOptions.allowedRoot, absolute);
  const durationSec =
    kind === "audio" || kind === "video" ? probeDurationSec(absolute) : null;
  const pageCount = kind === "pdf" ? countPdfPages(buffer) : undefined;
  const videoLayers = kind === "video" ? effectiveVideoLayers(options) : undefined;
  const pdfLayers = kind === "pdf" ? effectivePdfLayers(options) : undefined;
  const pdfPages = kind === "pdf" ? effectivePdfPages(options) : undefined;
  const pdfPageOptions =
    kind === "pdf" ? normalizedPdfPageOptions(options) : undefined;

  let part: ContentPart;
  switch (kind) {
    case "image": {
      const imagePart: ImagePart = {
        type: "image",
        path: ref,
        mimeType,
        bytes,
        contentHash,
      };
      if (options.resolution !== undefined) imagePart.resolution = options.resolution;
      part = imagePart;
      break;
    }
    case "audio": {
      const audioPart: AudioPart = {
        type: "audio",
        path: ref,
        mimeType,
        bytes,
        contentHash,
      };
      if (options.sample_rate !== undefined) audioPart.sampleRate = options.sample_rate;
      if (options.channels !== undefined) audioPart.channels = options.channels;
      if (mimeType === "audio/l16") {
        audioPart.sampleRate = audioPart.sampleRate ?? 16000;
        audioPart.channels = audioPart.channels ?? 1;
      }
      if (durationSec !== null) audioPart.durationSec = durationSec;
      part = audioPart;
      break;
    }
    case "video": {
      const videoPart: VideoPart = {
        type: "video",
        path: ref,
        mimeType,
        bytes,
        contentHash,
      };
      if (options.resolution !== undefined) videoPart.resolution = options.resolution;
      if (options.fps !== undefined) videoPart.fps = options.fps;
      if (videoLayers !== undefined) {
        videoPart.layers = [...videoLayers];
        videoPart.content_layers = [...videoLayers];
      }
      if (options.start_offset !== undefined) {
        videoPart.start_offset = options.start_offset;
      }
      if (options.end_offset !== undefined) videoPart.end_offset = options.end_offset;
      if (durationSec !== null) videoPart.durationSec = durationSec;
      part = videoPart;
      break;
    }
    case "pdf": {
      const pdfPart: PdfPart = {
        type: "pdf",
        path: ref,
        mimeType,
        bytes,
        contentHash,
        pageCount,
      };
      if (options.resolution !== undefined) pdfPart.resolution = options.resolution;
      if (pdfLayers !== undefined) {
        pdfPart.layers = [...pdfLayers];
        pdfPart.content_layers = [...pdfLayers];
      }
      if (pdfPages !== undefined) pdfPart.pages = pdfPages;
      if (pdfPageOptions !== undefined) pdfPart.page_options = pdfPageOptions;
      part = pdfPart;
      break;
    }
  }

  const meta: Record<string, unknown> = { path: ref, kind, mimeType, bytes };
  if (options.resolution !== undefined) meta.resolution = options.resolution;
  if (options.fps !== undefined) meta.fps = options.fps;
  if (videoLayers !== undefined) meta.layers = videoLayers;
  if (pdfLayers !== undefined) meta.layers = pdfLayers;
  if (videoLayers !== undefined) meta.content_layers = videoLayers;
  if (pdfLayers !== undefined) meta.content_layers = pdfLayers;
  if (options.start_offset !== undefined) meta.start_offset = options.start_offset;
  if (options.end_offset !== undefined) meta.end_offset = options.end_offset;
  if (pdfPages !== undefined) meta.pages = pdfPages;
  if (pdfPageOptions !== undefined) meta.page_options = pdfPageOptions;
  if (kind === "audio" && part.type === "audio") {
    if (part.sampleRate !== undefined) meta.sample_rate = part.sampleRate;
    if (part.channels !== undefined) meta.channels = part.channels;
  }
  if (kind === "audio" || kind === "video") meta.durationSec = durationSec;
  if (kind === "pdf") meta.pageCount = pageCount;

  const content = describeMedia(kind, mimeType, bytes, {
    resolution: options.resolution,
    fps: options.fps,
    layers: kind === "video" ? videoLayers : pdfLayers,
    pages: pdfPages,
    page_options: pdfPageOptions,
    start_offset: options.start_offset,
    end_offset: options.end_offset,
    sample_rate: kind === "audio" && part.type === "audio" ? part.sampleRate : undefined,
    channels: kind === "audio" && part.type === "audio" ? part.channels : undefined,
    durationSec,
    pageCount,
  });

  return {
    id: uniqueId(ref, used),
    content,
    seqIndex,
    sourceRef: ref,
    meta,
    parts: [part],
    contentHash,
  };
}

function inferKindFromUrl(url: URL): MediaKind | null {
  if (isYouTubeUrl(url.toString())) return "video";
  const extension = path.extname(url.pathname).toLowerCase().replace(/^\./, "");
  if (["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff", "heic", "heif"].includes(extension)) return "image";
  // webm/mpeg/mp4 бывают видео-контейнерами: для legacy URL без kind считаем их video.
  if (["mp4", "mov", "avi", "webm", "mpeg", "mpg", "wmv", "flv", "3gp", "3g2"].includes(extension)) return "video";
  if (["wav", "mp3", "m4a", "aac", "ogg", "flac", "opus", "l16", "pcm", "aiff", "aif"].includes(extension)) return "audio";
  if (extension === "pdf") return "pdf";
  return null;
}

function inferMimeForUrl(url: URL, kind: MediaKind): string {
  if (kind === "video" && isYouTubeUrl(url.toString())) return "video/mp4";
  const extension = path.extname(url.pathname).toLowerCase().replace(/^\./, "");
  const map: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    bmp: "image/bmp",
    tif: "image/tiff",
    tiff: "image/tiff",
    heic: "image/heic",
    heif: "image/heif",
    wav: "audio/wav",
    mp3: "audio/mpeg",
    mpeg: kind === "video" ? "video/mpeg" : "audio/mpeg",
    m4a: "audio/mp4",
    aac: "audio/aac",
    ogg: "audio/ogg",
    flac: "audio/flac",
    opus: "audio/opus",
    webm: kind === "video" ? "video/webm" : "audio/webm",
    l16: "audio/l16",
    pcm: "audio/l16",
    aiff: "audio/aiff",
    aif: "audio/aiff",
    mp4: kind === "audio" ? "audio/mp4" : "video/mp4",
    mov: "video/quicktime",
    avi: "video/x-msvideo",
    mpg: "video/mpeg",
    wmv: "video/x-ms-wmv",
    flv: "video/x-flv",
    "3gp": "video/3gpp",
    "3g2": "video/3gpp",
    pdf: "application/pdf",
  };
  const mapped = map[extension];
  if (mapped !== undefined) return mapped;
  switch (kind) {
    case "image":
      return "image/jpeg";
    case "audio":
      return "audio/wav";
    case "video":
      return "video/mp4";
    case "pdf":
      return "application/pdf";
  }
}

async function processRemoteMedia(
  kind: MediaKind,
  rawUrl: string,
  options: MediaPartOptions,
  readOptions: ReadMediaSourceOptions,
  seqIndex: number,
  used: Set<string>,
  prevalidatedUrl?: URL,
): Promise<MediaSourceItem> {
  let url: URL;
  if (prevalidatedUrl !== undefined) {
    url = prevalidatedUrl;
  } else {
    try {
      url = await validateRemoteUrl(rawUrl, readOptions.lookupHost);
    } catch (error) {
      if (error instanceof UrlValidationError) {
        throw new MediaError("invalid_url", error.message);
      }
      throw error;
    }
  }
  if (isYouTubeUrl(url.toString()) && kind !== "video") {
    throw new MediaError(
      "invalid_url",
      "YouTube URL допустим только для video-части",
    );
  }
  const inferredUrlKind = inferKindFromUrl(url);
  const extension = path.extname(url.pathname).toLowerCase().replace(/^\./, "");
  const ambiguousAudioVideo =
    ["mp4", "mpeg", "webm"].includes(extension) &&
    (kind === "audio" || kind === "video");
  if (
    inferredUrlKind !== null &&
    inferredUrlKind !== kind &&
    !ambiguousAudioVideo
  ) {
    throw new MediaError(
      "invalid_mime_type",
      `kind=${kind} не совпадает с расширением URL .${extension} (${inferredUrlKind})`,
    );
  }
  for (const issue of mediaOptionIssues(kind, options)) {
    throw new MediaError("invalid_source", issue.message);
  }
  const mimeType = inferMimeForUrl(url, kind);
  const normalizedUrl = rawUrl.trim();
  const contentHash = createHash("sha256").update(normalizedUrl).digest("hex");
  const videoLayers = kind === "video" ? effectiveVideoLayers(options) : undefined;
  const pdfLayers = kind === "pdf" ? effectivePdfLayers(options) : undefined;
  const pdfPages = kind === "pdf" ? effectivePdfPages(options) : undefined;
  const pdfPageOptions =
    kind === "pdf" ? normalizedPdfPageOptions(options) : undefined;

  let part: ContentPart;
  switch (kind) {
    case "image": {
      const imagePart: ImagePart = {
        type: "image",
        url: normalizedUrl,
        mimeType,
        contentHash,
      };
      if (options.resolution !== undefined) imagePart.resolution = options.resolution;
      part = imagePart;
      break;
    }
    case "audio": {
      const audioPart: AudioPart = {
        type: "audio",
        url: normalizedUrl,
        mimeType,
        contentHash,
      };
      if (options.sample_rate !== undefined) audioPart.sampleRate = options.sample_rate;
      if (options.channels !== undefined) audioPart.channels = options.channels;
      if (mimeType === "audio/l16") {
        audioPart.sampleRate = audioPart.sampleRate ?? 16000;
        audioPart.channels = audioPart.channels ?? 1;
      }
      part = audioPart;
      break;
    }
    case "video": {
      const videoPart: VideoPart = {
        type: "video",
        url: normalizedUrl,
        mimeType,
        contentHash,
      };
      if (options.resolution !== undefined) videoPart.resolution = options.resolution;
      if (options.fps !== undefined) videoPart.fps = options.fps;
      if (videoLayers !== undefined) {
        videoPart.layers = [...videoLayers];
        videoPart.content_layers = [...videoLayers];
      }
      if (options.start_offset !== undefined) {
        videoPart.start_offset = options.start_offset;
      }
      if (options.end_offset !== undefined) videoPart.end_offset = options.end_offset;
      part = videoPart;
      break;
    }
    case "pdf": {
      const pdfPart: PdfPart = {
        type: "pdf",
        url: normalizedUrl,
        mimeType,
        contentHash,
      };
      if (options.resolution !== undefined) pdfPart.resolution = options.resolution;
      if (pdfLayers !== undefined) {
        pdfPart.layers = [...pdfLayers];
        pdfPart.content_layers = [...pdfLayers];
      }
      if (pdfPages !== undefined) pdfPart.pages = pdfPages;
      if (pdfPageOptions !== undefined) pdfPart.page_options = pdfPageOptions;
      part = pdfPart;
      break;
    }
  }

  const meta: Record<string, unknown> = { url: normalizedUrl, kind, mimeType };
  if (options.resolution !== undefined) meta.resolution = options.resolution;
  if (options.fps !== undefined) meta.fps = options.fps;
  if (kind === "video") {
    if (videoLayers !== undefined) meta.layers = videoLayers;
    if (videoLayers !== undefined) meta.content_layers = videoLayers;
    if (options.start_offset !== undefined) meta.start_offset = options.start_offset;
    if (options.end_offset !== undefined) meta.end_offset = options.end_offset;
  }
  if (kind === "pdf") {
    if (pdfLayers !== undefined) meta.layers = pdfLayers;
    if (pdfLayers !== undefined) meta.content_layers = pdfLayers;
    if (pdfPages !== undefined) meta.pages = pdfPages;
    if (pdfPageOptions !== undefined) meta.page_options = pdfPageOptions;
  }
  if (kind === "audio" && part.type === "audio") {
    if (part.sampleRate !== undefined) meta.sample_rate = part.sampleRate;
    if (part.channels !== undefined) meta.channels = part.channels;
  }

  const content = describeMedia(kind, mimeType, undefined, {
    url: normalizedUrl,
    resolution: options.resolution,
    fps: options.fps,
    layers: kind === "video" ? videoLayers : pdfLayers,
    pages: pdfPages,
    page_options: pdfPageOptions,
    start_offset: options.start_offset,
    end_offset: options.end_offset,
    sample_rate: kind === "audio" && part.type === "audio" ? part.sampleRate : undefined,
    channels: kind === "audio" && part.type === "audio" ? part.channels : undefined,
  });

  return {
    id: uniqueId(normalizedUrl, used),
    content,
    seqIndex,
    sourceRef: normalizedUrl,
    meta,
    parts: [part],
    contentHash,
  };
}

async function processMixedParts(
  inputParts: MediaInputPart[],
  readOptions: ReadMediaSourceOptions,
): Promise<MediaSourceItem> {
  const used = new Set<string>();
  // Сохраняем порядок чередования частей ровно как передал пользователь.
  const ordered = inputParts;
  const normalizedParts: ContentPart[] = [];
  const contentChunks: string[] = [];
  const hashes: string[] = [];
  let firstSourceRef: string | null = null;
  const mediaKinds = new Set<MediaKind>();

  for (const [index, inputPart] of ordered.entries()) {
    if (inputPart.type === "text") {
      let text: string;
      if (inputPart.text !== undefined) {
        text = inputPart.text;
      } else {
        const absolute = resolveMediaPath(
          inputPart.path as string,
          readOptions.allowedRoot,
        );
        let size: number;
        try {
          const stat = statSync(absolute);
          if (!stat.isFile()) {
            throw new MediaError("invalid_source", `Не файл: ${inputPart.path}`);
          }
          size = stat.size;
        } catch (error) {
          if (error instanceof MediaError) throw error;
          throw new MediaError(
            "source_not_found",
            `Файл не найден: ${inputPart.path}`,
          );
        }
        const limit = readOptions.maxMediaBytes ?? MAX_MEDIA_BYTES_DEFAULT;
        if (size > limit) {
          throw new MediaError(
            "media_too_large",
            `Текстовая часть ${inputPart.path} (${size} байт) превышает лимит ${limit} байт`,
          );
        }
        try {
          text = readFileSync(absolute, "utf8");
        } catch (error) {
          throw new MediaError(
            "source_read_failed",
            `Не удалось прочитать текстовую часть: ${(error as Error).message}`,
          );
        }
        if (text.includes("\u0000")) {
          throw new MediaError(
            "invalid_mime_type",
            "Текстовая часть содержит бинарные данные",
          );
        }
        if (firstSourceRef === null) {
          firstSourceRef = relativeMediaRef(readOptions.allowedRoot, absolute);
        }
      }
      const part: ContentPart = { type: "text", text };
      normalizedParts.push(part);
      contentChunks.push(text);
      hashes.push(createHash("sha256").update(text, "utf8").digest("hex"));
      continue;
    }

    const options = optionsFromPart(inputPart);
    if (inputPart.path !== undefined) {
      const item = processMediaPath(
        inputPart.path,
        inputPart.type,
        options,
        readOptions,
        index,
        used,
      );
      normalizedParts.push(...item.parts);
      contentChunks.push(item.content);
      hashes.push(item.contentHash);
      mediaKinds.add(inputPart.type);
      if (firstSourceRef === null) firstSourceRef = item.sourceRef;
    } else {
      const item = await processRemoteMedia(
        inputPart.type,
        inputPart.url as string,
        options,
        readOptions,
        index,
        used,
      );
      normalizedParts.push(...item.parts);
      contentChunks.push(item.content);
      hashes.push(item.contentHash);
      mediaKinds.add(inputPart.type);
      if (firstSourceRef === null) firstSourceRef = item.sourceRef;
    }
  }

  const content = contentChunks.join("\n");
  const contentHash = createHash("sha256").update(hashes.join(":"), "utf8").digest("hex");
  const kind = mediaKinds.size === 1 ? ([...mediaKinds][0] as MediaKind) : mediaKinds.size > 1 ? "mixed" : "text";
  return {
    id: uniqueId("media", used),
    content,
    seqIndex: 0,
    sourceRef: firstSourceRef,
    meta: {
      kind,
      parts: normalizedParts,
      part_types: normalizedParts.map((part) => part.type),
      mixedParts: true,
    },
    parts: normalizedParts,
    contentHash,
  };
}

/**
 * Читает `MediaSource` в `SourceItem[]`: legacy path/paths/url/urls дают один
 * элемент на файл/URL; `parts` — один упорядоченный mixed-элемент (text→media).
 * В `parts`/`meta` только пути/URL/метаданные, без base64 и байтов.
 */
export async function readMediaSource(
  source: MediaSource,
  options: ReadMediaSourceOptions,
): Promise<MediaSourceItem[]> {
  if (source.parts !== undefined) {
    return [await processMixedParts(source.parts, options)];
  }

  const baseOptions = optionsFromSource(source);
  const used = new Set<string>();
  const localEntries = source.paths ?? (source.path !== undefined ? [source.path] : null);
  if (localEntries !== null) {
    if (source.kind !== undefined) {
      for (const issue of mediaOptionIssues(source.kind, baseOptions)) {
        throw new MediaError("invalid_source", issue.message);
      }
    }
    return localEntries.map((inputPath, index) =>
      processMediaPath(inputPath, source.kind, baseOptions, options, index, used),
    );
  }

  const remoteEntries =
    source.urls ?? (source.url !== undefined ? [source.url] : null);
  if (remoteEntries === null) {
    throw new MediaError(
      "invalid_source",
      "media: укажите ровно одно из полей path, paths, url, urls или parts",
    );
  }
  const items: MediaSourceItem[] = [];
  for (const [index, rawUrl] of remoteEntries.entries()) {
    let kind = source.kind;
    let prevalidatedUrl: URL | undefined;
    if (kind === undefined) {
      try {
        prevalidatedUrl = await validateRemoteUrl(rawUrl, options.lookupHost);
      } catch (error) {
        if (error instanceof UrlValidationError) {
          throw new MediaError("invalid_url", error.message);
        }
        throw error;
      }
      const inferred = inferKindFromUrl(prevalidatedUrl);
      if (inferred === null) {
        throw new MediaError(
          "invalid_source",
          "media: для URL укажите kind или используйте URL с известным расширением",
        );
      }
      kind = inferred;
    }
    items.push(
      await processRemoteMedia(
        kind,
        rawUrl,
        baseOptions,
        options,
        index,
        used,
        prevalidatedUrl,
      ),
    );
  }
  return items;
}
