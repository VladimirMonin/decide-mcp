import type { ModelAlias, ProviderName } from "./types.js";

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
