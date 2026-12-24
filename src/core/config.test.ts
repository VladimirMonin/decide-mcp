import assert from "node:assert/strict";
import test from "node:test";
import {
  ConfigError,
  describeConfig,
  parseConfig,
} from "./config.js";

const polzaEnv = {
  DECIDE_PROVIDER: "polza",
  POLZA_API_KEY: "pza_test_key",
};

test("встроенный дефолт: google / gemini-decision-2 (alias gemini2)", () => {
  const config = parseConfig({ GEMINI_API_KEY: "gem_test_key" });

  assert.equal(config.provider.name, "google");
  assert.equal(config.defaultModel, "gemini2");
  assert.equal(
    config.provider.decisionsUrl,
    "https://generativelanguage.googleapis.com/v1beta/decisions",
  );
  assert.equal(config.dbPath, ".decide-mcp/runs.sqlite");
  assert.equal(config.allowedRoot, ".");
  assert.equal(config.maxConcurrency, 4);
  assert.equal(config.timeoutMs, 30_000);
});

test("ENV DECIDE_PROVIDER/DECIDE_MODEL переопределяют встроенный дефолт", () => {
  const config = parseConfig(polzaEnv);

  assert.equal(config.provider.name, "polza");
  assert.equal(config.provider.decisionsUrl, "https://polza.ai/api/v1/systemone");
  assert.equal(
    config.provider.catalogUrl,
    "https://polza.ai/api/v1/models/catalog",
  );
  // Без DECIDE_MODEL действует встроенный дефолт gemini2.
  assert.equal(config.defaultModel, "gemini2");
});

test("DECIDE_MODEL принимает алиас и provider model ID; приоритет выше legacy", () => {
  const aliasConfig = parseConfig({
    GEMINI_API_KEY: "gem_test_key",
    DECIDE_MODEL: "gemini-decision-2",
  });
  assert.equal(aliasConfig.defaultModel, "gemini2");

  const precedence = parseConfig({
    DECIDE_PROVIDER: "google",
    GEMINI_API_KEY: "gem_test_key",
    DECIDE_MODEL: "gemini2",
    DECIDE_DEFAULT_MODEL: "jev",
  });
  assert.equal(precedence.defaultModel, "gemini2");

  assert.throws(
    () =>
      parseConfig({
        GEMINI_API_KEY: "gem_test_key",
        DECIDE_MODEL: "unknown-model",
      }),
    ConfigError,
  );
});

test("требует ключ активного провайдера", () => {
  assert.throws(
    () => parseConfig({ DECIDE_PROVIDER: "polza" }),
    (error: unknown) =>
      error instanceof ConfigError && error.message.includes("POLZA_API_KEY"),
  );
  assert.throws(
    () => parseConfig({}),
    (error: unknown) =>
      error instanceof ConfigError && error.message.includes("GEMINI_API_KEY"),
  );
});

test("строит URL OpenRouter из общего base URL", () => {
  const config = parseConfig({
    DECIDE_PROVIDER: "openrouter",
    OPENROUTER_API_KEY: "sk-or-test",
    OPENROUTER_BASE_URL: "https://openrouter.ai/api/v1",
  });

  assert.equal(
    config.provider.decisionsUrl,
    "https://openrouter.ai/api/v1/systemone",
  );
  assert.equal(
    config.provider.catalogUrl,
    "https://openrouter.ai/api/v1/models?output_modalities=decisions",
  );
});

test("отклоняет неизвестного провайдера и модель", () => {
  assert.throws(
    () => parseConfig({ DECIDE_PROVIDER: "unknown", POLZA_API_KEY: "x" }),
    ConfigError,
  );
  assert.throws(
    () =>
      parseConfig({
        ...polzaEnv,
        DECIDE_DEFAULT_MODEL: "gpt",
      }),
    ConfigError,
  );
});

test("сводка конфигурации не содержит ключ", () => {
  const config = parseConfig({
    ...polzaEnv,
    POLZA_API_KEY: "pza_super_secret",
  });
  const summary = JSON.stringify(describeConfig(config));

  assert.equal(summary.includes("pza_super_secret"), false);
  assert.equal(summary.includes("apiKey"), false);
  assert.match(summary, /"provider":"polza"/);
});

test("google: базовые URL по умолчанию и decisions/catalog пути", () => {
  const config = parseConfig({
    DECIDE_PROVIDER: "google",
    GEMINI_API_KEY: "gem_test_key",
  });

  assert.equal(config.provider.name, "google");
  assert.equal(config.provider.baseUrl, "https://generativelanguage.googleapis.com");
  assert.equal(
    config.provider.decisionsUrl,
    "https://generativelanguage.googleapis.com/v1beta/decisions",
  );
  assert.equal(
    config.provider.catalogUrl,
    "https://generativelanguage.googleapis.com/v1beta/models",
  );
  assert.equal(config.provider.apiKey, "gem_test_key");
});

test("google: требует GEMINI_API_KEY и обрезает пробелы/уважает base URL", () => {
  assert.throws(
    () => parseConfig({ DECIDE_PROVIDER: "google" }),
    (error: unknown) =>
      error instanceof ConfigError && error.message.includes("GEMINI_API_KEY"),
  );
  const custom = parseConfig({
    DECIDE_PROVIDER: "google",
    GEMINI_API_KEY: "  gem_custom  ",
    GEMINI_BASE_URL: "https://example.test/api",
  });
  assert.equal(custom.provider.apiKey, "gem_custom");
  assert.equal(custom.provider.baseUrl, "https://example.test/api");
  assert.equal(custom.provider.decisionsUrl, "https://example.test/api/v1beta/decisions");
  assert.equal(custom.provider.catalogUrl, "https://example.test/api/v1beta/models");
});

test("google: DECIDE_DEFAULT_MODEL принимает gemini2", () => {
  const config = parseConfig({
    DECIDE_PROVIDER: "google",
    GEMINI_API_KEY: "gem_test_key",
    DECIDE_DEFAULT_MODEL: "gemini2",
  });
  assert.equal(config.defaultModel, "gemini2");
});

test("google: сводка конфигурации не содержит GEMINI_API_KEY", () => {
  const config = parseConfig({
    DECIDE_PROVIDER: "google",
    GEMINI_API_KEY: "gem_super_secret",
  });
  const summary = JSON.stringify(describeConfig(config));
  assert.equal(summary.includes("gem_super_secret"), false);
  assert.equal(summary.includes("apiKey"), false);
  assert.match(summary, /"provider":"google"/);
});

test("parseConfig собирает провайдеров с ключами в providers", () => {
  const config = parseConfig({
    DECIDE_PROVIDER: "google",
    GEMINI_API_KEY: "gem_test",
    POLZA_API_KEY: "pza_test",
    OPENROUTER_API_KEY: "sk-or-test",
  });
  assert.equal(config.provider.name, "google");
  assert.deepEqual(Object.keys(config.providers ?? {}).sort(), [
    "google",
    "openrouter",
    "polza",
  ]);
  assert.equal(config.providers?.polza?.name, "polza");
  assert.equal(config.providers?.openrouter?.name, "openrouter");
  assert.equal(config.providers?.google?.name, "google");
});


test("пустые/пробельные DECIDE_PROVIDER/DECIDE_MODEL/DECIDE_DEFAULT_MODEL откатываются к дефолтам", () => {
  for (const empty of ["", "   ", "\t\n"]) {
    const config = parseConfig({
      DECIDE_PROVIDER: empty,
      DECIDE_MODEL: empty,
      DECIDE_DEFAULT_MODEL: empty,
      GEMINI_API_KEY: "gem_test_key",
    });
    assert.equal(config.provider.name, "google");
    assert.equal(config.defaultModel, "gemini2");
  }

  // Пустой канонический DECIDE_MODEL не мешает legacy DECIDE_DEFAULT_MODEL.
  const legacy = parseConfig({
    DECIDE_PROVIDER: "polza",
    DECIDE_MODEL: "   ",
    DECIDE_DEFAULT_MODEL: "ms",
    POLZA_API_KEY: "pza_test",
  });
  assert.equal(legacy.provider.name, "polza");
  assert.equal(legacy.defaultModel, "ms");
});

test("отклоняет несовместимую пару default provider/model", () => {
  assert.throws(
    () =>
      parseConfig({
        DECIDE_PROVIDER: "google",
        GEMINI_API_KEY: "gem_test_key",
        DECIDE_MODEL: "jev",
      }),
    (error: unknown) =>
      error instanceof ConfigError && /не поддерживается/.test(error.message),
  );
});

test("пустые/пробельные ключи неактивных провайдеров и опциональные ENV из .env не роняют parseConfig", () => {
  const config = parseConfig({
    DECIDE_PROVIDER: "google",
    GEMINI_API_KEY: "gem_test_key",
    POLZA_API_KEY: "",
    OPENROUTER_API_KEY: "   ",
    POLZA_BASE_URL: "",
    OPENROUTER_BASE_URL: " ",
    GEMINI_BASE_URL: "",
    DECIDE_DB_PATH: "",
    DECIDE_ALLOWED_ROOT: "  ",
    DECIDE_MAX_CONCURRENCY: "",
    DECIDE_TIMEOUT_MS: "  ",
  });

  assert.equal(config.provider.name, "google");
  assert.deepEqual(Object.keys(config.providers ?? {}), ["google"]);
  assert.equal(config.dbPath, ".decide-mcp/runs.sqlite");
  assert.equal(config.allowedRoot, ".");
  assert.equal(config.maxConcurrency, 4);
  assert.equal(config.timeoutMs, 30_000);

  // Пустой ключ активного провайдера даёт понятную ошибку с именем переменной.
  assert.throws(
    () =>
      parseConfig({
        DECIDE_PROVIDER: "google",
        GEMINI_API_KEY: "   ",
        POLZA_API_KEY: "",
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.message.includes("GEMINI_API_KEY") &&
      !error.message.includes("Too small"),
  );
});
