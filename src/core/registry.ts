import type { ModelAlias, ProviderName } from "./types.js";
import type { MediaResolution } from "./schema.js";

export interface ModelPassport {
  alias: ModelAlias;
  /** ID модели на каждом шлюзе; провайдер может отсутствовать (например, google у стартовых моделей). */
  providerModelIds: Partial<Record<ProviderName, string>>;
  contextWindow: number;
  maxCompletionTokens: number | null;
  maxQuestionsPerRequest: number;
  /** Источник maxQuestionsPerRequest: живой HTTP 400 или документация. */
  maxQuestionsSource: "measured-2026-11-22" | "docs";
  /** Фактический тариф Polza AI за 1M входных токенов, ₽. */
  polzaInputPriceRubPerMillion: number;
  /**
   * Жёсткий потолок ступеней `score`: выше — ошибка рубрики.
   * `gemini` и `gemini2` по контракту принимают 2..255, у `ms`, `jev` и `luna` потолок 10.
   */
  maxScoreLevels: number;
  /**
   * Рекомендуемый потолок ступеней: выше него линтер выдаёт предупреждение,
   * но запуск не блокирует. У `gemini` и `gemini2` рекомендация Google ниже жёсткого
   * потолка (2..10), у остальных стартовых моделей оба значения совпадают.
   */
  recommendedScoreLevels: number;
  /** Базовая поддержка медиа; конкретный шлюз может переопределить в supportsMediaByProvider. */
  supportsMedia: boolean;
  /** Поддержка медиа по шлюзам (например, gemini2: google/openrouter true, polza false до probe). */
  supportsMediaByProvider?: Partial<Record<ProviderName, boolean>>;
  recommendedFor: string;
  /**
   * catalog-2026-11-22 — context window сверен с живым каталогом Polza AI.
   * Источник maxQuestionsPerRequest хранится отдельно в maxQuestionsSource.
   */
  limitsSource: "catalog-2026-11-22" | "docs";
}

export const MODEL_REGISTRY: Record<ModelAlias, ModelPassport> = {
  gemini: {
    alias: "gemini",
    providerModelIds: {
      polza: "google/gemini-decision-1",
      openrouter: "google/gemini-decision-1",
    },
    contextWindow: 262_144,
    maxCompletionTokens: 235_929,
    maxQuestionsPerRequest: 256,
    maxQuestionsSource: "measured-2026-11-22",
    polzaInputPriceRubPerMillion: 11.72,
    maxScoreLevels: 255,
    recommendedScoreLevels: 10,
    supportsMedia: false,
    recommendedFor:
      "Широкий скрининг (до 256 вопросов за вызов; 1000 элементов — несколькими батчами), первый этап воронки",
    limitsSource: "catalog-2026-11-22",
  },
  gemini2: {
    alias: "gemini2",
    providerModelIds: {
      google: "gemini-decision-2",
      openrouter: "google/gemini-decision-2",
      polza: "google/gemini-decision-2",
    },
    contextWindow: 262_144,
    maxCompletionTokens: null,
    maxQuestionsPerRequest: 1000,
    maxQuestionsSource: "docs",
    polzaInputPriceRubPerMillion: 0,
    maxScoreLevels: 255,
    recommendedScoreLevels: 10,
    supportsMedia: true,
    supportsMediaByProvider: { google: true, openrouter: true, polza: false },
    recommendedFor:
      "Мультимодальные проверки (текст, изображения, аудио, видео, PDF), длинный контекст 262K и до 1000 вопросов на Google; на OpenRouter supports_media=true, на Polza=false до живого probe",
    limitsSource: "docs",
  },
  ms: {
    alias: "ms",
    providerModelIds: {
      polza: "microsoft/microsoft-decision-1",
      openrouter: "microsoft/microsoft-decision-1",
    },
    contextWindow: 32_768,
    maxCompletionTokens: 29_491,
    maxQuestionsPerRequest: 150,
    maxQuestionsSource: "docs",
    polzaInputPriceRubPerMillion: 4.92,
    maxScoreLevels: 10,
    recommendedScoreLevels: 10,
    supportsMedia: false,
    recommendedFor:
      "Короткие шаги, выбор инструмента (When2Call); мягкий лимит ~150 вопросов",
    limitsSource: "catalog-2026-11-22",
  },
  jev: {
    alias: "jev",
    providerModelIds: {
      polza: "typesafe/jev",
      openrouter: "typesafe/jev-1.14",
    },
    contextWindow: 64_000,
    maxCompletionTokens: null,
    maxQuestionsPerRequest: 256,
    maxQuestionsSource: "docs",
    polzaInputPriceRubPerMillion: 17.09,
    maxScoreLevels: 10,
    recommendedScoreLevels: 10,
    supportsMedia: false,
    recommendedFor:
      "Базовая модель для кода и текстов, лучшая калибровка вероятностей",
    limitsSource: "catalog-2026-11-22",
  },
  luna: {
    alias: "luna",
    providerModelIds: {
      polza: "openai/gpt-6-luna-decisions",
      openrouter: "openai/gpt-6-luna-decisions",
    },
    contextWindow: 1_050_000,
    maxCompletionTokens: 945_000,
    maxQuestionsPerRequest: 200,
    maxQuestionsSource: "measured-2026-11-22",
    polzaInputPriceRubPerMillion: 11.72,
    maxScoreLevels: 10,
    recommendedScoreLevels: 10,
    supportsMedia: false,
    recommendedFor: "Длинные истории диалогов и крупные модули",
    limitsSource: "catalog-2026-11-22",
  },
};

export interface ResolvedModel extends ModelPassport {
  modelId: string;
}

export function providerSupportsModel(
  alias: ModelAlias,
  provider: ProviderName,
): boolean {
  return MODEL_REGISTRY[alias]?.providerModelIds[provider] !== undefined;
}

export function getModel(
  alias: ModelAlias,
  provider: ProviderName,
): ResolvedModel {
  const passport = MODEL_REGISTRY[alias];
  if (passport === undefined) {
    throw new Error(`Неизвестная модель: ${String(alias)}`);
  }
  const modelId = passport.providerModelIds[provider];
  if (modelId === undefined) {
    throw new Error(
      `У модели ${alias} нет ID на провайдере ${provider}: модель недоступна`,
    );
  }
  return {
    ...passport,
    modelId,
    supportsMedia:
      passport.supportsMediaByProvider?.[provider] ?? passport.supportsMedia,
  };
}

export function listModels(provider: ProviderName): ResolvedModel[] {
  return (Object.keys(MODEL_REGISTRY) as ModelAlias[])
    .filter((alias) => MODEL_REGISTRY[alias].providerModelIds[provider] !== undefined)
    .map((alias) => getModel(alias, provider));
}

// --- Capability matrix (provider, model) ------------------------------------

export const CAPABILITY_MODALITIES = [
  "text",
  "image",
  "audio",
  "video",
  "pdf",
] as const;
export type CapabilityModality = (typeof CAPABILITY_MODALITIES)[number];

export const CAPABILITY_FEATURES = [
  "video_offsets",
  "video_fps",
  "video_content_layers",
  "youtube_url",
  "remote_url",
  "pdf_page_options",
  "mixed_text_and_media",
  "mixed_resolution_per_part",
  "telephony_audio_mime",
] as const;
export type CapabilityFeature = (typeof CAPABILITY_FEATURES)[number];

export type CapabilityFeatureMap = Readonly<Record<CapabilityFeature, boolean>>;

export interface CapabilityResolutions {
  image: readonly MediaResolution[];
  video: readonly MediaResolution[];
  pdf: readonly MediaResolution[];
}

export type ImageDetailValue = "low" | "high" | "auto";

export interface ModelCapabilities {
  provider: ProviderName;
  /** Провайдерский ID модели — вторая часть ключа `(provider, model)`. */
  modelId: string;
  modalities: readonly CapabilityModality[];
  resolutionsByModality: CapabilityResolutions;
  features: CapabilityFeatureMap;
  /**
   * Явный маппинг `resolution` источника в `image_url.detail` OpenRouter.
   * Подтверждён Step 0 только `low -> low`; остальные значения не объявляем.
   */
  imageDetail?: Partial<Record<MediaResolution, ImageDetailValue>>;
  /** Модальности, для которых подтверждён remote HTTPS URL (Google: только image). */
  remoteUrlModalities?: readonly CapabilityModality[];
  /** Подтверждённые MIME-типы audio; вне списка preflight/адаптер отклоняют. */
  audioMimeTypes?: readonly string[];
}

function noResolutions(): CapabilityResolutions {
  return { image: [], video: [], pdf: [] };
}

function noFeatures(): CapabilityFeatureMap {
  return Object.fromEntries(
    CAPABILITY_FEATURES.map((feature) => [feature, false]),
  ) as Record<CapabilityFeature, boolean>;
}

function textOnlyCapabilities(
  provider: ProviderName,
  modelId: string,
): ModelCapabilities {
  return {
    provider,
    modelId,
    modalities: ["text"],
    resolutionsByModality: noResolutions(),
    features: noFeatures(),
  };
}

function buildCapabilityMatrix(): Record<
  ProviderName,
  Record<string, ModelCapabilities>
> {
  const matrix: Record<ProviderName, Record<string, ModelCapabilities>> = {
    polza: {},
    openrouter: {},
    google: {},
  };
  for (const alias of Object.keys(MODEL_REGISTRY) as ModelAlias[]) {
    for (const provider of ["polza", "openrouter", "google"] as const) {
      const modelId = MODEL_REGISTRY[alias].providerModelIds[provider];
      if (modelId !== undefined && matrix[provider][modelId] === undefined) {
        matrix[provider][modelId] = textOnlyCapabilities(provider, modelId);
      }
    }
  }

  matrix.google["gemini-decision-2"] = {
    provider: "google",
    modelId: "gemini-decision-2",
    modalities: [...CAPABILITY_MODALITIES],
    resolutionsByModality: {
      image: ["low", "medium", "high", "ultra_high"],
      video: ["low", "medium", "high"],
      pdf: ["low", "medium", "high"],
    },
    features: {
      video_offsets: true,
      video_fps: true,
      video_content_layers: true,
      youtube_url: true,
      remote_url: true,
      pdf_page_options: true,
      mixed_text_and_media: true,
      mixed_resolution_per_part: true,
      telephony_audio_mime: true,
    },
    // Step 0: HTTPS URL подтверждён только для image; YouTube — отдельно для video.
    remoteUrlModalities: ["image"],
    audioMimeTypes: [
      "audio/wav",
      "audio/x-wav",
      "audio/wave",
      "audio/mpeg",
      "audio/mp3",
      "audio/mp4",
      "audio/m4a",
      "audio/aac",
      "audio/ogg",
      "audio/opus",
      "audio/flac",
      "audio/aiff",
      "audio/l16",
    ],
  };

  matrix.openrouter["google/gemini-decision-2"] = {
    provider: "openrouter",
    modelId: "google/gemini-decision-2",
    modalities: [...CAPABILITY_MODALITIES],
    resolutionsByModality: {
      image: ["low"],
      video: [],
      pdf: [],
    },
    features: {
      video_offsets: false,
      video_fps: false,
      video_content_layers: false,
      youtube_url: false,
      remote_url: false,
      pdf_page_options: false,
      mixed_text_and_media: true,
      mixed_resolution_per_part: false,
      telephony_audio_mime: false,
    },
    imageDetail: { low: "low" },
    remoteUrlModalities: [],
    // Step 0: OpenRouter input_audio подтверждён только с format:"wav".
    audioMimeTypes: ["audio/wav", "audio/x-wav", "audio/wave"],
  };

  // Polza: модели gemini-decision-2 ещё нет; все возможности консервативно false.
  matrix.polza["google/gemini-decision-2"] = {
    provider: "polza",
    modelId: "google/gemini-decision-2",
    modalities: [],
    resolutionsByModality: noResolutions(),
    features: noFeatures(),
  };

  return matrix;
}

export const CAPABILITY_MATRIX = buildCapabilityMatrix();

export function getCapabilities(
  alias: ModelAlias,
  provider: ProviderName,
): ModelCapabilities {
  const model = getModel(alias, provider);
  const capabilities = CAPABILITY_MATRIX[provider][model.modelId];
  if (capabilities === undefined) {
    throw new Error(
      `Нет capability-матрицы для (${provider}, ${model.modelId})`,
    );
  }
  return capabilities;
}

export function getCapabilitiesForPair(
  provider: ProviderName,
  modelId: string,
): ModelCapabilities | undefined {
  return CAPABILITY_MATRIX[provider]?.[modelId];
}

/**
 * Провайдеры, поддерживающие модель-алиас и заданную проверку capability.
 * Используется preflight-ошибкой `unsupported_capability` для подсказки.
 */
export function supportingProviders(
  alias: ModelAlias,
  predicate: (capabilities: ModelCapabilities) => boolean,
): ProviderName[] {
  const providers: ProviderName[] = [];
  for (const provider of ["polza", "openrouter", "google"] as const) {
    if (!providerSupportsModel(alias, provider)) continue;
    const model = getModel(alias, provider);
    const capabilities = CAPABILITY_MATRIX[provider][model.modelId];
    if (capabilities !== undefined && predicate(capabilities)) {
      providers.push(provider);
    }
  }
  return providers;
}

/** Принимает алиас или провайдерский modelId и возвращает внутренний алиас. */
export function resolveModelAlias(value: string): ModelAlias | null {
  if ((Object.keys(MODEL_REGISTRY) as ModelAlias[]).includes(value as ModelAlias)) {
    return value as ModelAlias;
  }
  for (const alias of Object.keys(MODEL_REGISTRY) as ModelAlias[]) {
    if (Object.values(MODEL_REGISTRY[alias].providerModelIds).includes(value)) {
      return alias;
    }
  }
  return null;
}
