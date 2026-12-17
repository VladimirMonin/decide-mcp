/**
 * Preflight-валидатор capability-матрицы `(provider, model)`.
 *
 * Вызывается после нормализации источника в `ContentPart[]` и до `dry_run`
 * планирования/любого HTTP-запроса. При нарушении возвращает структурированную
 * ошибку с фичей, запрошенной парой и списком поддерживающих провайдеров.
 */
import type { ContentPart } from "./media.js";
import {
  CAPABILITY_MATRIX,
  getCapabilities,
  getModel,
  supportingProviders,
  type CapabilityFeature,
  type ModelCapabilities,
} from "./registry.js";
import type { MediaResolution } from "./schema.js";
import type { ModelAlias, ProviderName } from "./types.js";
import { isTelephonyAudioMime, isYouTubeUrl } from "./url.js";

export interface CapabilityViolation {
  feature: string;
  provider: ProviderName;
  model: string;
  modelAlias: ModelAlias;
  supportedProviders: ProviderName[];
  message: string;
  value?: unknown;
}

export interface PreflightInput {
  alias: ModelAlias;
  provider: ProviderName;
  /** Группы частей: один элемент источника на группу (или объединённый whole). */
  groups: ContentPart[][];
}

function makeViolation(
  alias: ModelAlias,
  provider: ProviderName,
  feature: string,
  predicate: (capabilities: ModelCapabilities) => boolean,
  value?: unknown,
): CapabilityViolation {
  const model = getModel(alias, provider);
  const supported = supportingProviders(alias, predicate);
  const withValue = value === undefined ? feature : `${feature}=${String(value)}`;
  const supportedText =
    supported.length > 0 ? supported.join(", ") : "нет провайдеров";
  return {
    feature,
    provider,
    model: model.modelId,
    modelAlias: alias,
    supportedProviders: supported,
    message:
      `Возможность ${withValue} не поддерживается для (${provider}, ${model.modelId})` +
      ` [model=${alias}]. Поддерживают: ${supportedText}.`,
    ...(value === undefined ? {} : { value }),
  };
}

function videoLayersOf(part: Extract<ContentPart, { type: "video" }>) {
  return part.content_layers ?? part.layers;
}

function pdfHasOptions(part: Extract<ContentPart, { type: "pdf" }>): boolean {
  return (
    part.page_options !== undefined ||
    part.content_layers !== undefined ||
    part.layers !== undefined ||
    part.pages !== undefined
  );
}

function featureViolation(
  alias: ModelAlias,
  provider: ProviderName,
  feature: CapabilityFeature,
): CapabilityViolation | null {
  const capabilities = getCapabilities(alias, provider);
  if (capabilities.features[feature]) return null;
  return makeViolation(
    alias,
    provider,
    feature,
    (caps) => caps.features[feature],
  );
}

/**
 * Проверяет одну группу частей. Возвращает первое нарушение или `null`.
 */
export function validatePartsCapabilities(
  alias: ModelAlias,
  provider: ProviderName,
  parts: ContentPart[],
): CapabilityViolation | null {
  const capabilities = getCapabilities(alias, provider);

  for (const part of parts) {
    const modality = part.type;
    if (!capabilities.modalities.includes(modality)) {
      return makeViolation(alias, provider, `modality:${modality}`, (caps) =>
        caps.modalities.includes(modality),
      );
    }

    if (part.type === "image" || part.type === "video" || part.type === "pdf") {
      const resolution = part.resolution;
      if (resolution !== undefined) {
        const allowed = capabilities.resolutionsByModality[part.type];
        if (!allowed.includes(resolution)) {
          return makeViolation(
            alias,
            provider,
            `resolution:${part.type}`,
            (caps) =>
              caps.modalities.includes(part.type) &&
              caps.resolutionsByModality[part.type].includes(resolution),
            resolution,
          );
        }
      }
    }

    if (part.type === "video") {
      if (part.start_offset !== undefined || part.end_offset !== undefined) {
        const violation = featureViolation(alias, provider, "video_offsets");
        if (violation !== null) return violation;
      }
      if (part.fps !== undefined) {
        const violation = featureViolation(alias, provider, "video_fps");
        if (violation !== null) return violation;
      }
      if (videoLayersOf(part) !== undefined) {
        const violation = featureViolation(
          alias,
          provider,
          "video_content_layers",
        );
        if (violation !== null) return violation;
      }
    }

    if (part.type === "pdf" && pdfHasOptions(part)) {
      const violation = featureViolation(alias, provider, "pdf_page_options");
      if (violation !== null) return violation;
    }

    if (part.type === "audio") {
      if (capabilities.audioMimeTypes !== undefined) {
        const mime = part.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
        if (!capabilities.audioMimeTypes.includes(mime)) {
          return makeViolation(
            alias,
            provider,
            "audio_mime_type",
            (caps) =>
              caps.modalities.includes("audio") &&
              (caps.audioMimeTypes ?? []).includes(mime),
            mime,
          );
        }
      }
      if (isTelephonyAudioMime(part.mimeType)) {
        const violation = featureViolation(
          alias,
          provider,
          "telephony_audio_mime",
        );
        if (violation !== null) return violation;
      }
    }

    if ("url" in part && part.url !== undefined) {
      const youtube = isYouTubeUrl(part.url);
      if (youtube) {
        if (part.type !== "video") {
          return makeViolation(
            alias,
            provider,
            "youtube_url",
            (caps) =>
              caps.features.youtube_url &&
              caps.modalities.includes("video"),
            part.type,
          );
        }
        const violation = featureViolation(alias, provider, "youtube_url");
        if (violation !== null) return violation;
      } else if (!capabilities.features.remote_url) {
        const violation = featureViolation(alias, provider, "remote_url");
        if (violation !== null) return violation;
      } else {
        const allowedModalities = capabilities.remoteUrlModalities ?? [];
        if (!allowedModalities.includes(part.type)) {
          return makeViolation(
            alias,
            provider,
            `remote_url:${part.type}`,
            (caps) =>
              caps.features.remote_url &&
              (caps.remoteUrlModalities ?? []).includes(part.type),
            part.type,
          );
        }
      }
    }
  }

  const hasText = parts.some((part) => part.type === "text");
  const hasMedia = parts.some((part) => part.type !== "text");
  if (hasText && hasMedia && !capabilities.features.mixed_text_and_media) {
    const violation = featureViolation(
      alias,
      provider,
      "mixed_text_and_media",
    );
    if (violation !== null) return violation;
  }

  const resolutions = new Set<MediaResolution>();
  for (const part of parts) {
    if (
      (part.type === "image" ||
        part.type === "video" ||
        part.type === "pdf") &&
      part.resolution !== undefined
    ) {
      resolutions.add(part.resolution);
    }
  }
  if (
    resolutions.size > 1 &&
    !capabilities.features.mixed_resolution_per_part
  ) {
    const violation = featureViolation(
      alias,
      provider,
      "mixed_resolution_per_part",
    );
    if (violation !== null) return violation;
  }

  return null;
}

/** Проверяет все группы запроса (для whole — одну объединённую). */
export function validateRequestCapabilities(
  input: PreflightInput,
): CapabilityViolation | null {
  // Убеждаемся, что матрица существует для пары до обхода.
  if (CAPABILITY_MATRIX[input.provider]?.[getModel(input.alias, input.provider).modelId] === undefined) {
    throw new Error(
      `Нет capability-матрицы для (${input.provider}, ${input.alias})`,
    );
  }
  for (const parts of input.groups) {
    const violation = validatePartsCapabilities(
      input.alias,
      input.provider,
      parts,
    );
    if (violation !== null) return violation;
  }
  return null;
}
