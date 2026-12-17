import assert from "node:assert/strict";
import test from "node:test";
import { batchLimitsFor, planBatches } from "./batcher.js";
import {
  CAPABILITY_MATRIX,
  MODEL_REGISTRY,
  getCapabilities,
  getModel,
  listModels,
  resolveModelAlias,
  supportingProviders,
} from "./registry.js";
import { MODEL_ALIASES } from "./types.js";

test("реестр содержит пять моделей, включая gemini2", () => {
  assert.deepEqual(Object.keys(MODEL_REGISTRY).sort(), [...MODEL_ALIASES].sort());
  assert.equal(MODEL_ALIASES.length, 5);
  assert.ok(MODEL_ALIASES.includes("gemini2"));
  assert.equal(listModels("polza").length, 5);
  assert.equal(listModels("openrouter").length, 5);
  assert.deepEqual(
    listModels("google").map((model) => model.alias),
    ["gemini2"],
  );
});

test("окна контекста совпадают с каталогом Polza на 2026-11-22", () => {
  assert.equal(MODEL_REGISTRY.gemini.contextWindow, 262_144);
  assert.equal(MODEL_REGISTRY.ms.contextWindow, 32_768);
  assert.equal(MODEL_REGISTRY.jev.contextWindow, 64_000);
  assert.equal(MODEL_REGISTRY.luna.contextWindow, 1_050_000);
});

test("ID моделей различаются для Jev на Polza и OpenRouter", () => {
  assert.equal(getModel("jev", "polza").modelId, "typesafe/jev");
  assert.equal(getModel("jev", "openrouter").modelId, "typesafe/jev-1.14");
  assert.equal(
    getModel("luna", "polza").modelId,
    "openai/gpt-6-luna-decisions",
  );
});

test("на Polza медиа выключено у всех моделей, включая gemini2 до probe", () => {
  for (const model of listModels("polza")) {
    assert.equal(model.supportsMedia, false, model.alias);
  }
});

test("паспорт gemini2: ID, лимиты и поддержка медиа по провайдерам", () => {
  const passport = MODEL_REGISTRY.gemini2;
  assert.deepEqual(passport.providerModelIds, {
    google: "gemini-decision-2",
    openrouter: "google/gemini-decision-2",
    polza: "google/gemini-decision-2",
  });
  assert.equal(passport.contextWindow, 262_144);
  assert.equal(passport.maxCompletionTokens, null);
  assert.equal(passport.maxQuestionsPerRequest, 1000);
  assert.equal(passport.maxQuestionsSource, "docs");
  assert.equal(passport.maxScoreLevels, 255);
  assert.equal(passport.recommendedScoreLevels, 10);
  assert.equal(passport.polzaInputPriceRubPerMillion, 0);
  assert.equal(passport.limitsSource, "docs");
  assert.equal(passport.supportsMedia, true);
  assert.deepEqual(passport.supportsMediaByProvider, {
    google: true,
    openrouter: true,
    polza: false,
  });
  assert.match(passport.recommendedFor, /1000/);
  assert.match(passport.recommendedFor, /262K/);

  const google = getModel("gemini2", "google");
  assert.equal(google.modelId, "gemini-decision-2");
  assert.equal(google.supportsMedia, true);
  assert.equal(google.contextWindow, 262_144);
  assert.equal(google.maxQuestionsPerRequest, 1000);
  assert.equal(getModel("gemini2", "openrouter").modelId, "google/gemini-decision-2");
  assert.equal(getModel("gemini2", "openrouter").supportsMedia, true);
  assert.equal(getModel("gemini2", "polza").modelId, "google/gemini-decision-2");
  assert.equal(getModel("gemini2", "polza").supportsMedia, false);
});

test("стартовые модели недоступны на google, getModel бросает понятную ошибку", () => {
  for (const alias of ["gemini", "ms", "jev", "luna"] as const) {
    assert.throws(
      () => getModel(alias, "google"),
      (error: unknown) =>
        error instanceof Error && /google/.test(error.message) && new RegExp(alias).test(error.message),
    );
    assert.equal(getModel(alias, "polza").supportsMedia, false);
    assert.equal(getModel(alias, "openrouter").supportsMedia, false);
  }
});

test("план батча не превышает maxQuestionsPerRequest модели", () => {
  const questionIds = ["first", "second"];
  const rubric = {
    questions: {
      first: { type: "bool" as const, instructions: "Первый вопрос?" },
      second: { type: "bool" as const, instructions: "Второй вопрос?" },
    },
  };
  const items = Array.from({ length: 300 }, (_unused, index) => ({
    id: `step_${String(index + 1).padStart(3, "0")}`,
    content: "небольшой фрагмент",
  }));

  for (const alias of MODEL_ALIASES) {
    const model = getModel(alias, "polza");
    const plan = planBatches({
      modelAlias: alias,
      limits: batchLimitsFor(model),
      rubric,
      items,
    });
    assert.ok(plan.batches.length > 0, `${alias}: план пуст`);
    for (const batch of plan.batches) {
      assert.ok(
        batch.items.length * batch.questionIds.length <=
          model.maxQuestionsPerRequest,
        `${alias}: ${batch.items.length} элементов × ${batch.questionIds.length} вопросов > ${model.maxQuestionsPerRequest}`,
      );
    }
    assert.equal(plan.questionsPerItem, questionIds.length);
  }
});

test("лимиты вопросов gemini/luna соответствуют живым HTTP 400", () => {
  assert.equal(MODEL_REGISTRY.gemini.maxQuestionsPerRequest, 256);
  assert.equal(MODEL_REGISTRY.luna.maxQuestionsPerRequest, 200);
  assert.equal(
    MODEL_REGISTRY.gemini.maxQuestionsSource,
    "measured-2026-11-22",
  );
  assert.equal(
    MODEL_REGISTRY.luna.maxQuestionsSource,
    "measured-2026-11-22",
  );
});

test("тарифы Polza за 1M входных токенов", () => {
  assert.equal(MODEL_REGISTRY.gemini.polzaInputPriceRubPerMillion, 11.72);
  assert.equal(MODEL_REGISTRY.ms.polzaInputPriceRubPerMillion, 4.92);
  assert.equal(MODEL_REGISTRY.jev.polzaInputPriceRubPerMillion, 17.09);
  assert.equal(MODEL_REGISTRY.luna.polzaInputPriceRubPerMillion, 11.72);
  assert.equal(MODEL_REGISTRY.gemini2.polzaInputPriceRubPerMillion, 0);
});


test("capability-матрица: google, openrouter и polza по живым фактам Step 0", () => {
  const google = getCapabilities("gemini2", "google");
  assert.equal(google.provider, "google");
  assert.equal(google.modelId, "gemini-decision-2");
  assert.deepEqual(google.modalities, ["text", "image", "audio", "video", "pdf"]);
  assert.deepEqual(google.resolutionsByModality, {
    image: ["low", "medium", "high", "ultra_high"],
    video: ["low", "medium", "high"],
    pdf: ["low", "medium", "high"],
  });
  for (const feature of Object.values(google.features)) {
    assert.equal(feature, true);
  }
  assert.deepEqual(google.remoteUrlModalities, ["image"]);
  assert.ok(google.audioMimeTypes?.includes("audio/l16"));
  assert.ok(google.audioMimeTypes?.includes("audio/wav"));

  const openrouter = getCapabilities("gemini2", "openrouter");
  assert.equal(openrouter.modelId, "google/gemini-decision-2");
  assert.deepEqual(openrouter.modalities, ["text", "image", "audio", "video", "pdf"]);
  assert.deepEqual(openrouter.resolutionsByModality, {
    image: ["low"],
    video: [],
    pdf: [],
  });
  assert.deepEqual(openrouter.imageDetail, { low: "low" });
  assert.deepEqual(openrouter.audioMimeTypes, ["audio/wav", "audio/x-wav", "audio/wave"]);
  assert.equal(openrouter.features.mixed_text_and_media, true);
  assert.equal(openrouter.features.video_offsets, false);
  assert.equal(openrouter.features.video_fps, false);
  assert.equal(openrouter.features.video_content_layers, false);
  assert.equal(openrouter.features.pdf_page_options, false);
  assert.equal(openrouter.features.mixed_resolution_per_part, false);
  assert.equal(openrouter.features.remote_url, false);
  assert.equal(openrouter.features.youtube_url, false);
  assert.equal(openrouter.features.telephony_audio_mime, false);

  const polza = getCapabilities("gemini2", "polza");
  assert.deepEqual(polza.modalities, []);
  assert.deepEqual(polza.resolutionsByModality, { image: [], video: [], pdf: [] });
  for (const feature of Object.values(polza.features)) {
    assert.equal(feature, false);
  }
  assert.deepEqual(Object.keys(CAPABILITY_MATRIX).sort(), ["google", "openrouter", "polza"]);
});

test("resolveModelAlias принимает alias и provider model ID; supportingProviders считает фичи", () => {
  assert.equal(resolveModelAlias("gemini2"), "gemini2");
  assert.equal(resolveModelAlias("gemini-decision-2"), "gemini2");
  assert.equal(resolveModelAlias("google/gemini-decision-2"), "gemini2");
  assert.equal(resolveModelAlias("typesafe/jev-1.14"), "jev");
  assert.equal(resolveModelAlias("unknown"), null);

  assert.deepEqual(
    supportingProviders("gemini2", (caps) => caps.modalities.includes("image")),
    ["openrouter", "google"],
  );
  assert.deepEqual(
    supportingProviders("gemini2", (caps) => caps.features.video_offsets),
    ["google"],
  );
  assert.deepEqual(
    supportingProviders("gemini2", (caps) => caps.resolutionsByModality.video.includes("ultra_high")),
    [],
  );
});
