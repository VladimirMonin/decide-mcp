import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  MODEL_ALIASES,
  PROVIDER_NAMES,
  type ModelAlias,
  type ProviderName,
} from "./types.js";
import { providerSupportsModel, resolveModelAlias } from "./registry.js";

const DEFAULT_POLZA_BASE_URL = "https://polza.ai/api/v1";
const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

export const DEFAULT_PROVIDER: ProviderName = "google";
export const DEFAULT_MODEL: ModelAlias = "gemini2";

const rawConfigSchema = z.object({
  DECIDE_PROVIDER: z.enum(PROVIDER_NAMES).default(DEFAULT_PROVIDER),
  POLZA_API_KEY: z.string().trim().min(1).optional(),
  OPENROUTER_API_KEY: z.string().trim().min(1).optional(),
  GEMINI_API_KEY: z.string().trim().min(1).optional(),
  POLZA_BASE_URL: z.string().url().default(DEFAULT_POLZA_BASE_URL),
  OPENROUTER_BASE_URL: z.string().url().default(DEFAULT_OPENROUTER_BASE_URL),
  GEMINI_BASE_URL: z.string().url().default(DEFAULT_GEMINI_BASE_URL),
  /** Канонический ENV выбора модели; алиас или provider model ID. */
  DECIDE_MODEL: z.string().trim().min(1).optional(),
  /** Обратная совместимость со старым именем переменной. */
  DECIDE_DEFAULT_MODEL: z.enum(MODEL_ALIASES).optional(),
  DECIDE_DB_PATH: z.string().trim().min(1).default(".decide-mcp/runs.sqlite"),
  DECIDE_ALLOWED_ROOT: z.string().trim().min(1).default("."),
  DECIDE_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  DECIDE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(30_000),
});

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

const ENV_FALLBACK_KEYS = [
  "DECIDE_PROVIDER",
  "DECIDE_MODEL",
  "DECIDE_DEFAULT_MODEL",
  "POLZA_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "POLZA_BASE_URL",
  "OPENROUTER_BASE_URL",
  "GEMINI_BASE_URL",
  "DECIDE_DB_PATH",
  "DECIDE_ALLOWED_ROOT",
  "DECIDE_MAX_CONCURRENCY",
  "DECIDE_TIMEOUT_MS",
] as const;

/**
 * Пустые/пробельные значения опциональных ENV и неиспользуемых ключей
 * (например, `POLZA_API_KEY=` из шаблона `.env.example`) означают «не задано»:
 * иначе Zod-валидация падает вместо отката к дефолтам или понятной ошибки ключа.
 */
function normalizeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const normalized: NodeJS.ProcessEnv = { ...env };
  for (const key of ENV_FALLBACK_KEYS) {
    const value = normalized[key];
    if (typeof value === "string" && value.trim().length === 0) {
      delete normalized[key];
    }
  }
  return normalized;
}

export const PROVIDER_ENV_KEYS: Record<
  ProviderName,
  "POLZA_API_KEY" | "OPENROUTER_API_KEY" | "GEMINI_API_KEY"
> = {
  polza: "POLZA_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  google: "GEMINI_API_KEY",
};

export interface ProviderConfig {
  name: ProviderName;
  apiKey: string;
  baseUrl: string;
  decisionsUrl: string;
  catalogUrl: string;
}

export interface AppConfig {
  provider: ProviderConfig;
  /**
   * Все провайдеры, для которых в env есть API-ключ. Активный `provider`
   * всегда входит в карту; в ручных тестовых конфигах карта может отсутствовать.
   */
  providers?: Partial<Record<ProviderName, ProviderConfig>>;
  defaultModel: ModelAlias;
  dbPath: string;
  allowedRoot: string;
  maxConcurrency: number;
  timeoutMs: number;
}

export interface ConfigSummary {
  provider: ProviderName;
  baseUrl: string;
  defaultModel: ModelAlias;
  dbPath: string;
  allowedRoot: string;
  maxConcurrency: number;
  timeoutMs: number;
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const field = issue.path.length > 0 ? issue.path.join(".") : "env";
      return `${field}: ${issue.message}`;
    })
    .join("; ");
}

function joinUrl(baseUrl: string, suffix: string): string {
  const normalized = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(suffix, normalized).toString();
}

interface ParsedEnvData {
  DECIDE_PROVIDER: ProviderName;
  POLZA_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  GEMINI_API_KEY?: string;
  POLZA_BASE_URL: string;
  OPENROUTER_BASE_URL: string;
  GEMINI_BASE_URL: string;
  DECIDE_MODEL?: string;
  DECIDE_DEFAULT_MODEL?: ModelAlias;
  DECIDE_DB_PATH: string;
  DECIDE_ALLOWED_ROOT: string;
  DECIDE_MAX_CONCURRENCY: number;
  DECIDE_TIMEOUT_MS: number;
}

function buildProviderConfig(
  providerName: ProviderName,
  data: ParsedEnvData,
): ProviderConfig | undefined {
  let apiKey: string | undefined;
  let baseUrl: string;
  let decisionsUrl: string;
  let catalogUrl: string;

  switch (providerName) {
    case "polza":
      apiKey = data.POLZA_API_KEY;
      baseUrl = data.POLZA_BASE_URL;
      decisionsUrl = joinUrl(baseUrl, "systemone");
      catalogUrl = joinUrl(baseUrl, "models/catalog");
      break;
    case "openrouter":
      apiKey = data.OPENROUTER_API_KEY;
      baseUrl = data.OPENROUTER_BASE_URL;
      decisionsUrl = joinUrl(baseUrl, "systemone");
      catalogUrl = joinUrl(baseUrl, "models?output_modalities=decisions");
      break;
    case "google":
      apiKey = data.GEMINI_API_KEY;
      baseUrl = data.GEMINI_BASE_URL;
      decisionsUrl = joinUrl(baseUrl, "v1beta/decisions");
      catalogUrl = joinUrl(baseUrl, "v1beta/models");
      break;
  }

  if (!apiKey) return undefined;
  return { name: providerName, apiKey, baseUrl, decisionsUrl, catalogUrl };
}

export function parseConfig(env: NodeJS.ProcessEnv): AppConfig {
  const parsed = rawConfigSchema.safeParse(normalizeEnv(env));
  if (!parsed.success) {
    throw new ConfigError(`Некорректная конфигурация: ${formatIssues(parsed.error)}`);
  }

  const data = parsed.data;
  const modelInput = data.DECIDE_MODEL ?? data.DECIDE_DEFAULT_MODEL ?? DEFAULT_MODEL;
  const defaultModel = resolveModelAlias(modelInput);
  if (defaultModel === null) {
    throw new ConfigError(
      `Неизвестная модель DECIDE_MODEL=${modelInput}; допустимы ${MODEL_ALIASES.join(", ")} или ID модели.`,
    );
  }
  const providerName = data.DECIDE_PROVIDER;
  const providers: Partial<Record<ProviderName, ProviderConfig>> = {};
  for (const name of PROVIDER_NAMES) {
    const providerConfig = buildProviderConfig(name, data);
    if (providerConfig !== undefined) providers[name] = providerConfig;
  }

  const active = providers[providerName];
  if (active === undefined) {
    throw new ConfigError(
      `Для DECIDE_PROVIDER=${providerName} не задан ${PROVIDER_ENV_KEYS[providerName]}. Добавьте ключ в .env.`,
    );
  }
  if (!providerSupportsModel(defaultModel, providerName)) {
    throw new ConfigError(
      `Модель ${defaultModel} не поддерживается провайдером ${providerName}. Укажите совместимую модель в DECIDE_MODEL или смените DECIDE_PROVIDER.`,
    );
  }

  return {
    provider: active,
    providers,
    defaultModel,
    dbPath: data.DECIDE_DB_PATH,
    allowedRoot: data.DECIDE_ALLOWED_ROOT,
    maxConcurrency: data.DECIDE_MAX_CONCURRENCY,
    timeoutMs: data.DECIDE_TIMEOUT_MS,
  };
}

/** Конфиг провайдера из карты или активного `provider`; `undefined`, если ключа нет. */
export function providerConfigFor(
  config: AppConfig,
  provider: ProviderName,
): ProviderConfig | undefined {
  const fromMap = config.providers?.[provider];
  if (fromMap !== undefined) return fromMap;
  if (config.provider.name === provider) return config.provider;
  return undefined;
}

/** Провайдеры, у которых есть конфиг/API-ключ (для `decide_models` и подсказок). */
export function configuredProviderNames(config: AppConfig): ProviderName[] {
  const found = new Set<ProviderName>();
  if (config.providers !== undefined) {
    for (const name of PROVIDER_NAMES) {
      if (config.providers[name] !== undefined) found.add(name);
    }
  }
  if (providerConfigFor(config, config.provider.name) !== undefined) {
    found.add(config.provider.name);
  }
  return PROVIDER_NAMES.filter((name) => found.has(name));
}

export function providerEnvKey(provider: ProviderName): string {
  return PROVIDER_ENV_KEYS[provider];
}

/** Summary without the API key; safe to print and log. */
export function describeConfig(config: AppConfig): ConfigSummary {
  return {
    provider: config.provider.name,
    baseUrl: config.provider.baseUrl,
    defaultModel: config.defaultModel,
    dbPath: config.dbPath,
    allowedRoot: config.allowedRoot,
    maxConcurrency: config.maxConcurrency,
    timeoutMs: config.timeoutMs,
  };
}

export function projectRoot(): string {
  return fileURLToPath(new URL("../../", import.meta.url));
}

export function defaultEnvPath(): string {
  return path.join(projectRoot(), ".env");
}

/** Loads .env without overriding variables that are already set. */
export function loadEnvFile(envFile: string = defaultEnvPath()): boolean {
  if (!existsSync(envFile)) return false;
  try {
    process.loadEnvFile(envFile);
    return true;
  } catch (error) {
    throw new ConfigError(
      `Не удалось прочитать ${envFile}: ${(error as Error).message}`,
    );
  }
}

export interface LoadConfigOptions {
  envFile?: string;
  env?: NodeJS.ProcessEnv;
  loadEnv?: boolean;
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  if (options.loadEnv !== false) loadEnvFile(options.envFile);
  return parseConfig(options.env ?? process.env);
}
