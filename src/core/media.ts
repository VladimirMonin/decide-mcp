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
  type MediaKind,
  type MediaResolution,
  type MediaSource,
  type PdfLayer,
  type VideoLayer,
} from "./schema.js";

// --- ContentPart (contracts.md §2) ------------------------------------------

export interface TextPart {
  type: "text";
  text: string;
}

export interface ImagePart {
  type: "image";
  /** Путь относительно DECIDE_ALLOWED_ROOT (прямые слэши), не абсолютный. */
  path: string;
  mimeType: string;
  bytes: number;
  resolution?: MediaResolution;
  /** SHA-256 байт файла. */
  contentHash: string;
  /** Необязательная длительность (у изображений обычно не используется). */
  durationSec?: number;
}

export interface AudioPart {
  type: "audio";
  path: string;
  mimeType: string;
  bytes: number;
  contentHash: string;
  durationSec?: number;
}

export interface VideoPart {
  type: "video";
  path: string;
  mimeType: string;
  bytes: number;
  resolution?: MediaResolution;
  fps?: number;
  layers?: VideoLayer[];
  contentHash: string;
  durationSec?: number;
}

export interface PdfPart {
  type: "pdf";
  path: string;
  mimeType: string;
  bytes: number;
  resolution?: MediaResolution;
  layers?: PdfLayer[];
  pages?: { start?: number; end?: number };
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
  const detected = detectMime(buffer);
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
  bytes: number,
  options: {
    resolution?: MediaResolution;
    fps?: number;
    layers?: VideoLayer[] | PdfLayer[];
    pages?: { start?: number; end?: number };
    durationSec?: number | null;
    pageCount?: number;
  },
): string {
  const tokens = ["[media", mimeType, formatBytes(bytes)];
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

function processMediaPath(
  inputPath: string,
  source: MediaSource,
  options: ReadMediaSourceOptions,
  seqIndex: number,
  used: Set<string>,
): MediaSourceItem {
  const absolute = resolveMediaPath(inputPath, options.allowedRoot);

  let size: number;
  try {
    const stat = statSync(absolute);
    if (!stat.isFile()) {
      throw new MediaError("invalid_source", `Не файл: ${inputPath}`);
    }
    size = stat.size;
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw new MediaError(
      "source_not_found",
      `Файл не найден: ${inputPath}`,
    );
  }

  const header = readHeader(absolute, size);
  const detected = detectMediaMime(header, inputPath);
  if (source.kind !== undefined && source.kind !== detected.kind) {
    throw new MediaError(
      "invalid_mime_type",
      `kind=${source.kind} не совпадает с фактическим видом ${detected.kind} (${detected.mimeType}): ${inputPath}`,
    );
  }
  const kind = detected.kind;
  const mimeType = detected.mimeType;

  for (const issue of mediaOptionIssues(kind, source)) {
    throw new MediaError("invalid_source", issue.message);
  }

  const defaultLimit =
    kind === "pdf" ? MAX_PDF_BYTES_DEFAULT : MAX_MEDIA_BYTES_DEFAULT;
  const limit = options.maxMediaBytes ?? defaultLimit;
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
  const ref = relativeMediaRef(options.allowedRoot, absolute);

  const durationSec =
    kind === "audio" || kind === "video"
      ? probeDurationSec(absolute)
      : null;
  const pageCount = kind === "pdf" ? countPdfPages(buffer) : undefined;

  const layers =
    kind === "video"
      ? (source.layers as VideoLayer[] | undefined)
      : kind === "pdf"
        ? (source.layers as PdfLayer[] | undefined)
        : undefined;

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
      if (source.resolution !== undefined) {
        imagePart.resolution = source.resolution;
      }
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
      if (source.resolution !== undefined) {
        videoPart.resolution = source.resolution;
      }
      if (source.fps !== undefined) videoPart.fps = source.fps;
      if (layers !== undefined) videoPart.layers = layers as VideoLayer[];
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
      if (source.resolution !== undefined) {
        pdfPart.resolution = source.resolution;
      }
      if (layers !== undefined) pdfPart.layers = layers as PdfLayer[];
      if (source.pages !== undefined) pdfPart.pages = source.pages;
      part = pdfPart;
      break;
    }
  }

  const meta: Record<string, unknown> = {
    path: ref,
    kind,
    mimeType,
    bytes,
  };
  if (source.resolution !== undefined) meta.resolution = source.resolution;
  if (source.fps !== undefined) meta.fps = source.fps;
  if (layers !== undefined) meta.layers = layers;
  if (source.pages !== undefined) meta.pages = source.pages;
  if (kind === "audio" || kind === "video") meta.durationSec = durationSec;
  if (kind === "pdf") meta.pageCount = pageCount;

  const content = describeMedia(kind, mimeType, bytes, {
    resolution: source.resolution,
    fps: source.fps,
    layers,
    pages: source.pages,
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

/**
 * Читает `MediaSource` в `SourceItem[]`: один элемент на путь, без base64/байтов,
 * с `ContentPart` (путь относительно корня, MIME, размер, настройки, хэш).
 */
export function readMediaSource(
  source: MediaSource,
  options: ReadMediaSourceOptions,
): MediaSourceItem[] {
  const hasPath = source.path !== undefined;
  const hasPaths = source.paths !== undefined;
  if (hasPath === hasPaths) {
    throw new MediaError(
      "invalid_source",
      "media: укажите ровно одно из полей path или paths",
    );
  }
  const inputPaths = source.paths ?? [source.path as string];
  if (inputPaths.length === 0) {
    throw new MediaError("invalid_source", "media: paths не может быть пустым");
  }

  // Явный kind позволяет отловить несовместимые настройки до чтения файла.
  if (source.kind !== undefined) {
    for (const issue of mediaOptionIssues(source.kind, source)) {
      throw new MediaError("invalid_source", issue.message);
    }
  }

  const used = new Set<string>();
  return inputPaths.map((inputPath, index) =>
    processMediaPath(inputPath, source, options, index, used),
  );
}
