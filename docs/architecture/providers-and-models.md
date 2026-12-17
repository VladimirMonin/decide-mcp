# 03. Провайдеры (Google AI Studio / Polza AI / OpenRouter), модели, мультимедиа и батчинг

## 1. Единый интерфейс провайдера (`DecisionProvider`)

Чтобы подключать прямые API (Google Decisions API, OpenAI `/v1/decisions`, TypeSafe AI) и локальные модели без переписывания ядра, все сетевые вызовы скрыты за одним интерфейсом:

```ts
export interface ProviderBatchRequest {
  modelAlias: ModelAlias;
  /** Упорядоченный state: guide/текст и/или медиа-части (пути/метаданные, contentHash, без base64; contracts.md §2). */
  state: ContentPart[];
  questions: Record<string, QuestionDef>;
  extraHeaders?: Record<string, string>;
}

export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number; // у decision-моделей обычно 0
  costRub?: number;
  costUsd?: number;
  /** Провайдерские метаданные ответа (usage breakdown, response_id, response_model). */
  providerMeta?: Record<string, unknown>;
}

export interface ProviderBatchResponse {
  answers: Record<string, NormalizedAnswer>;
  rawAnswers: Record<string, unknown>;
  usage: ProviderUsage;
  latencyMs: number;
  responseModel: string | null;
  /** Те же метаданные, что и в `usage.providerMeta`. */
  providerMeta?: Record<string, unknown>;
}

export interface DecisionProvider {
  readonly name: ProviderName | string;
  decide(req: ProviderBatchRequest): Promise<ProviderBatchResponse>;
  fetchCatalog(): Promise<CatalogModelInfo[]>;
}
```

Текстовые шлюзы **Polza AI** и **OpenRouter** обслуживает **`SystemOneProvider`**, параметризованный профилем шлюза; для OpenRouter он расширяется мультимодальным массивом `state`. Нативный **Google AI Studio Decisions API** обслуживает отдельный **`GoogleDecisionsProvider`**. Ядро передаёт адаптерам `ContentPart[]` с путями/метаданными без base64; адаптер сам читает файл на границе сети и выбирает inline base64 или Files API.

**Мультипровайдерный MCP, дефолт и capability-матрица.** MCP-сервер (`src/servers/mcp.ts`) держит ленивый `ProviderPool` — `Map<ProviderName, DecisionProvider>` для одной сессии: адаптер создаётся при первом живом вызове этого шлюза и переиспользуется дальше. Встроенный дефолт — **`google / gemini2` (`gemini-decision-2`)**; иерархия выбора: CLI-флаг/MCP-параметр `provider`/`model` → ENV `DECIDE_PROVIDER`/`DECIDE_MODEL` (legacy `DECIDE_DEFAULT_MODEL` ниже приоритетом) → `.env`/конфиг → встроенный дефолт. Пустые/пробельные значения `DECIDE_PROVIDER`/`DECIDE_MODEL`/`DECIDE_DEFAULT_MODEL` считаются незаданными и откатываются к дефолту. `model` принимает алиас или provider model ID и резолвится в алиас. Явный `provider` выбирает шлюз по ключу из `.env` (`POLZA_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`); если ключа нет, возвращается `provider_not_configured` с именем переменной (без значения ключа). Если `model` не поддерживается дефолтным шлюзом, движок не переключает шлюз молча: это `provider_mismatch` с подсказкой `provider: "<alt>"` при единственном настроенном альтернативном шлюзе. Возможности пары `(provider, model)` задаёт декларативная матрица в `src/core/registry.ts` (`modalities`, `resolutionsByModality`, `features`, `imageDetail`); движок не содержит `if (provider === ...)` в логике возможностей, а preflight до `dry_run`/сети возвращает `unsupported_capability` с `feature`, `provider`, `model`, `model_alias`, `supported_providers`. `decide_models` возвращает дефолт, статусы провайдеров, `capability_matrix` и `capabilities` у каждой модели; `provider_mismatch` возникает только когда запрошенная модель реально не поддерживается выбранным шлюзом.

---

## 1a. Capability-матрица `(provider, model)`

Источник правды — `CAPABILITY_MATRIX` в `src/core/registry.ts` (ключ `provider` + `providerModelId`); `getCapabilities(alias, provider)` используется preflight-валидатором `src/core/preflight.ts` и `decide_models`. Записи:

| Пара | `modalities` | `resolutionsByModality` | features / примечание |
|---|---|---|---|
| `google` / `gemini-decision-2` | `text,image,audio,video,pdf` | image `low,medium,high,ultra_high`; video `low,medium,high`; pdf `low,medium,high` | все 9 features `true`; `remoteUrlModalities=["image"]` (HTTPS URL только image, YouTube — video); `audioMimeTypes` включает wav/mp3/aac/ogg/flac/opus/aiff/l16 |
| `openrouter` / `google/gemini-decision-2` | `text,image,audio,video,pdf` | image `low` (через явный `imageDetail:{low:"low"}`); video/pdf `[]` | только `mixed_text_and_media=true`; остальные 8 features `false`; `remoteUrlModalities=[]`; `audioMimeTypes=["audio/wav","audio/x-wav","audio/wave"]` (mp3/ogg/flac отклоняются `audio_mime_type`) |
| `polza` / `google/gemini-decision-2` | `[]` | пусто | все features `false` (модели нет) |

Preflight вызывается после нормализации `Source` в `ContentPart[]` и до `dry_run`/HTTP; нарушение даёт `unsupported_capability` c `feature`, `provider`, `model`, `model_alias`, `supported_providers`. В движке нет ветвлений по конкретному провайдеру в проверке возможностей.

---

## 2. Сравнение и совместимость Polza AI, OpenRouter и Google AI Studio

**Polza AI** и **OpenRouter** поддерживают протокол **System One** (`POST /api/v1/systemone`), что позволяет переключаться между ними сменой `DECIDE_PROVIDER`. **Google AI Studio** использует отдельный нативный **Decisions API** (`POST /v1beta/decisions`) и провайдер `google`.

| Параметр | Polza AI | OpenRouter | Google AI Studio (`gemini2`) |
| :--- | :--- | :--- | :--- |
| **Endpoint принятия решений** | `POST https://polza.ai/api/v1/systemone` | `POST https://openrouter.ai/api/v1/systemone` (также `POST /api/alpha/decisions`) | `POST https://generativelanguage.googleapis.com/v1beta/decisions` |
| **Endpoint каталога моделей** | `GET https://polza.ai/api/v1/models/catalog` | `GET https://openrouter.ai/api/v1/models?output_modalities=decisions` | В Шаге 0 не опрашивался; паспорт пока статический из `MODEL_REGISTRY` |
| **Авторизация** | `Authorization: Bearer ${POLZA_API_KEY}` | `Authorization: Bearer ${OPENROUTER_API_KEY}` | `GEMINI_API_KEY` (ключ только в `.env`) |
| **Дополнительные заголовки** | Не требуются (опционально `User-Agent`) | Опционально `HTTP-Referer`, `X-Title` | Не задавались; SDK `google-genai` |
| **Учёт стоимости в ответе** | `usage.cost_rub` (рубли) | `usage.cost` / расчёт по тарифу USD за 1M входных токенов | Поля стоимости нет; `costUsd` рассчитывается по `$0.10 / 1M` входных, `$0` выходных |
| **Служебный overhead токенов** | **+280 токенов** к каждому запросу (документировано провайдером) | Учитывается единым резервом (`+280`) | В `usage` приходят фактические токены по модальностям; резерв `+280` остаётся страховкой планировщика |
| **Типичная задержка прокси** | ~1 сек (таймаут `30s`) | ~0.3–1.0 сек | В Step 0: 174.7–1672.8 мс на запрос (включая cold start) |
| **Мультимодальность** | `google/gemini-decision-2`: консервативно `modalities=[]`, все capabilities `false` (модели нет; live не запускался) | `google/gemini-decision-2`: подтверждены live `text, image, audio, video, pdf`; `detail:"low"`; PDF `type:"file"`; `resolution/fps/offsets/page_options` отклоняются HTTP 400 | `gemini-decision-2`: подтверждены live `text, image, audio, video, pdf`, mixed text+media, per-part resolution, video offsets/fps/layers, PDF page_options/3 resolution, HTTPS image URL, YouTube URL, `audio/l16`; `ultra_high` video/pdf — HTTP 400 |

### `GoogleDecisionsProvider` (факты Step 0 2026-12-17)

Проверено живыми прогонами `google-genai` 3.9.0 / `v1beta` на `gemini-decision-2`; полный отчёт — [Step 0 multimodal full](../verification/step0-multimodal-full-2026-12-17.md), ранний отчёт — [Step 0 2026-12-16](../verification/step0-gemini-d2-2026-12-16.md).

* **Endpoint:** `POST {GEMINI_BASE_URL}/v1beta/decisions`, тело `{ model: "gemini-decision-2", input, questions }`; `questions` — словарь, `bool→noul`, `choice.options→criteria`, `score.levels→criteria`.
* **Текст:** `input` строка; для mixed text+media `input` — массив блоков `{type:"text",text}` и медиа-блоков в верхнем уровне.
* **Image/audio inline:** `{type:"image"|"audio", data:<base64 без data:>, mime_type, resolution?}`; `audio/l16` несёт `sample_rate`/`channels` (Step 0: 16000/1); `audio/wav` — без этих полей. Per-part `resolution`: `low=256`, `medium=529`, `high=1089`, `ultra_high=2209` image-токенов на кадре 300×300 PNG; mixed `low + ultra_high` аддитивен (2465).
* **Видео:** Files API `uri` + `resolution` + `processing:{type:"static", content_layers:["frames"|"audio"], fps, start_offset?, end_offset?}`. Подтверждены окна `0s..5s`/`5s..10s`, `fps=1/2`, `resolution=low/high`; image-токены `low=64/кадр`, `high=256/кадр`; `ultra_high` — HTTP 400 `invalid_request` с `supported levels are LOW, MEDIUM, HIGH`. Files API upload/poll ACTIVE/delete в `finally`; после delete `files.get` 403 и `files.list=0`.
* **PDF:** блок `{type:"document", data|uri, mime_type:"application/pdf", resolution?, processing:{type:"static", page_options:{content_layers?, start_page?, end_page?}}}`. Подтверждены `content_layers` `page_image`/`page_text`/оба, `resolution` low/medium/high (HTTP 200), `ultra_high` — HTTP 400. Image-токены `page_image`: 260/532/1080 на страницу (`low/medium/high`); `page_text` не даёт image-токенов.
* **Внешние URL:** HTTPS image URL — `{type:"image", uri, mime_type, resolution}`; YouTube — `{type:"video", uri:<youtube URL>, resolution, processing}` без `mime_type`; оба приняты HTTP 200. Другие HTTPS URL (audio/pdf/обычное video) не подтверждены и отклоняются preflight `remote_url:*`/адаптером.
* **Ответ:** только `answers` и `usage`; поля `model` нет → `responseModel: null`; `usage` содержит `total_input_tokens`, `total_output_tokens`, `input_tokens_by_modality`; `providerMeta` сохраняет `input_tokens_by_modality` (без выдуманных нулей) и `cost_usd`; стоимость считается адаптером `$0.10/1M` input, `$0` output. По батчам `providerMeta` агрегируется движком в `RunStats.provider_meta` (`stats.provider_meta`): `provider`, `response_model` (разные версии — через запятую), `cost_usd` суммируется, `input_tokens_by_modality` суммируется по модальностям; у `dry_run` — `null`.
* **Ошибки:** `HTTP 400` c `{"error":{"code":"invalid_request","message":"..."}}` — `bad_request`, не `safety_blocked`, батч не делится/ретраится. `ultra_high` video/pdf должен отсекаться preflight `unsupported_capability` до сети. Telephony-фича подтверждена только для `audio/l16` (alaw/mulaw не объявляются).
* **Фактический E2E через `DecisionEngine`:** mixed `text + image(low) + image(ultra_high)` 2615 in / 0 out / `$0.0002615`; видео-окно 0..5s `low` fps2 1086 in / `$0.0001086`; PDF `page_image+page_text` low 755 in / `$0.0000755`; `inspect` вернул метаданные без base64; `files.list=0` после видео.

### `SystemOneProvider`: мультимодальный `state` на OpenRouter (факты Step 0 2026-12-17)

Для **OpenRouter** (`google/gemini-decision-2`) подтверждены live все пять модальностей; endpoint `POST https://openrouter.ai/api/v1/systemone` (и `/api/v1/decisions` — оба приняли одинаковый конверт). Медиа передаются в верхнеуровневом массиве `state`:

```json
{
  "model": "google/gemini-decision-2",
  "state": [
    "Check this edited clip before export.",
    { "type": "image_url", "image_url": { "url": "data:image/png;base64,<base64>", "detail": "low" } },
    { "type": "input_audio", "input_audio": { "data": "<raw base64 без data:>", "format": "wav" } },
    { "type": "video_url", "video_url": { "url": "data:video/mp4;base64,<base64>" } },
    { "type": "file", "file": { "filename": "probe.pdf", "file_data": "data:application/pdf;base64,<base64>" } }
  ],
  "questions": { "has_audio_clipping": { "type": "noul", "instructions": "..." } }
}
```

* Подтверждённые форматы: `image_url.detail:"low"` (маппинг `source resolution low → detail low`; остальные значения `detail` не пробовались и не объявляются); `input_audio` с `format:"wav"` (raw base64 без `data:`); `video_url.url` data-URI; PDF — блок `type:"file"` с `file_data` data-URI. `resolution`/`fps`/`start_offset`/`end_offset`/`page_options` OpenRouter **отклоняет HTTP 400** (`Unrecognized key`) — не игнорирует; адаптер/capabilities-матрица отсекают их preflight `unsupported_capability` (adapter fallback `unsupported_media_for_provider`). Аудио на OpenRouter подтверждено только `audio/wav` (другие MIME, включая mp3/ogg/flac и telephony `audio/l16`, отклоняются preflight/адаптером); URL/YouTube/telephony консервативно `false`.
* **Ответ:** поля `answers,id,model,provider,usage`; `model` версионированный (`google/gemini-decision-2-20261215`), `provider` (`Google`/`Google AI Studio`), `usage` содержит `input_tokens`, `output_tokens`, `cost`, `cost_details`; `providerMeta` сохраняет `provider`, `response_id`, `upstream_provider`, `response_model`, `cost_usd`, `cost_details` и **не** добавляет `input_tokens_by_modality` (разбивки у OpenRouter нет; при агрегации в `RunStats.provider_meta` она не выдумывается). `usage.cost` используется как фактический `costUsd`; `RunStats.provider_meta` у `dry_run` — `null`.
* **Ограничения:** PDF без `page_options`/`resolution`; видео без `resolution/fps/content_layers/offsets`; image только подтверждённый `detail:"low"`; OpenRouter не поддерживает Files API. Статус: live probe выполнен (ключ взят из локального `.env` соседнего проекта через env, в репозиторий не сохранён); URL/YouTube/telephony остаются NOT RUN.

### Важный нюанс по формату `/api/v1/systemone` (Polza AI / OpenRouter)
* На входе передаются поля: `model`, `state` (текст/JSON; для OpenRouter с медиа — массив блоков), `questions` (словарь `{ question_id: { type, instructions, ... } }`).
* Внутренний тип `bool` адаптер `SystemOneProvider` всегда переводит в `"type": "noul"`.
* **`choice` и `score` на входе используют `criteria`, а не `options` / `levels`.** Адаптер переводит `choice.options` → `criteria` (словарь) и `score.levels` → `criteria` (массив). Запрос с внутренними именами отклоняется `HTTP 400 BAD_REQUEST` с путём `questions.<id>.criteria`.
* Ответ: `{ model, answers: { <question_id>: { type, noul | choice | score, confidence?, probabilities?, legend? } }, usage: { input_tokens, output_tokens, cost_rub } }`.
* `output_tokens` **не всегда 0**: в smoke 2026-11-22 `ms` вернула 3, `jev` — 69, `gemini` и `luna` — 0. `cost_rub` учитывает и выходные токены.
* `model` в ответе — версия с патчем или датой (`jev-1.14.0`, `google/gemini-decision-1-20261111`). Сохраняй ответившую строку как есть (у нативного Google поля `model` нет, см. выше).

Фактический срез и стоимость Polza: [Шаг 0 — smoke-тест](../verification/step0-smoke-2026-11-22.md); нативного Google: [Шаг 0 — Gemini Decision 2](../verification/step0-gemini-d2-2026-12-16.md).

---

## 3. Паспорт стартовых моделей (`MODEL_REGISTRY`)

Все значения лимитов сверяются с живым каталогом Polza AI на Шаге 0 и при необходимости корректируются в конфиге без правки кода батчера. Помимо четырёх стартовых моделей (`gemini`, `ms`, `jev`, `luna`) реестр содержит `gemini2` (Gemini Decision 2).

### `gemini2` (Gemini Decision 2)

| Параметр | Значение |
| :--- | :--- |
| **Алиас** | `gemini2` |
| **ID на Google** | `gemini-decision-2` |
| **ID на OpenRouter** | `google/gemini-decision-2` |
| **ID на Polza** | `google/gemini-decision-2` (модели нет; capability-матрица консервативно все `false`) |
| **Окно контекста** | 262 144 токена |
| **Макс. вопросов на запрос** | до **1000** на Google (docs; OpenRouter/Polza до отдельного probe не заявлять как проверенный потолок) |
| **Поддержка медиа** | `google` — все подтверждённые модальности/фичи; `openrouter` — пять модальностей, `detail:"low"`, PDF `file`, без offsets/fps/page_options/URL; `polza` — консервативно `false` (`modalities=[]`) |
| **Медиа-вход** | Текст, изображения (`low`/`medium`/`high`/`ultra_high`), сырое аудио без STT, видео (`frames`+`audio`, `processing.fps`), PDF (`page_text`/`page_image`, `pages`); `box` не поддерживается |
| **`noul` / `score.confidence`** | `noul` в полном `[0, 1]` (не зажимать в `[0.01, 0.99]`); `score.confidence` spread-aware и не равен `p_max` — правила в `contracts.md` §4 |
| **Лимиты `choice` / `score`** | `choice`: 2–255 опций (рек. ≤ 50); `score`: 2–255 ступеней (рек. 2–10) |
| **Тариф Google** | **$0.10 / 1M входных**, **$0 / 1M выходных**; поля `cost` в ответе нет — `costUsd` рассчитывается адаптером |

В `ModelPassport` поддержку медиа хранить по шлюзам (`supportsMedia: Record<ProviderName, boolean>`), потому что для `gemini2` Google и OpenRouter дают `true`, а Polza — `false` до проверки; `decide_models` возвращает `supports_media` для активного провайдера. `maxQuestionsSource` для `gemini2` на Google — `docs` (живой потолок 1000 в Step 0 не проверялся).

### Четыре стартовых модели (`gemini`, `ms`, `jev`, `luna`)

| Параметр | `gemini` | `ms` | `jev` | `luna` |
| :--- | :--- | :--- | :--- | :--- |
| **ID на Polza AI** | `google/gemini-decision-1` | `microsoft/microsoft-decision-1` | `typesafe/jev` | `openai/gpt-6-luna-decisions` |
| **ID на OpenRouter** | `google/gemini-decision-1` | `microsoft/microsoft-decision-1` | `typesafe/jev-1.14` | `openai/gpt-6-luna-decisions` |
| **Окно на запрос (`per_request`)** | 262 144 токенов | 32 768 токенов | 64 000 токенов (до 262K с danger-заголовком) | 1 050 000 токенов* |
| **Окно на 1 вопрос (`per_question`)** | 262 144 токенов | 32 768 токенов | **32 000 токенов** (двойной лимит!) | 1 050 000 токенов* |
| **Макс. вопросов на запрос** | 256 (замер 2026-11-22; документация обещала 1 000) | Нет жёсткого числа (мягкий лимит в коде: 150) | 256 на Polza AI (в прямом API — по окну) | 200 (замер 2026-11-22; документация обещала 400) |
| **Лимит опций `choice`** | 2–255 (рек. ≤ 50) | По окну (рек. ≤ 50) | 2–255 (рек. ≤ 50) | До 64–255* (рек. ≤ 50) |
| **Лимит ступеней `score`** | 2–255 (рек. 2–10) | 2–10 | **Жёстко 2–10** | 2–10 |
| **Диапазон `noul` / `confidence`** | `noul` зажат в `[0.01, 0.99]`; `confidence` есть везде (`max(p, 1-p)` для `noul`) | `noul` `[0..1]`; обучена на явный отказ `cannot tell` | У `noul` нет отдельного `confidence` (считаем в адаптере); у `choice`/`score` есть | Нет поля `confidence` в нативном API (считаем в адаптере) |
| **Поведение safety-фильтра** | HTTP 400 валит весь батч | Зависит от шлюза (готовимся к HTTP 400) | HTTP 400 валит весь батч | В прямом API частичный `refusal`; через прокси проверяем на Шаге 0 |
| **Тариф Polza, вход / 1M** | **11.72 ₽** (OR $0.10) | **4.92 ₽** (OR $0.042) | **17.09 ₽** (OR $0.042) | **11.72 ₽** (OR $0.10) |

*\*Обязательно проверить фактические `context_length` и потолок опций `choice` для `luna` на Polza AI в Шаге 0: на сторонних шлюзах иногда выставляется урезанный лимит (например, 65.5K контекста или 64 опции).

> **Тарифы Polza AI на 2026-11-23 (₽ за 1M входных токенов):** `gemini` 11.72, `ms` 4.92, `jev` 17.09, `luna` 11.72; в коде — `polzaInputPriceRubPerMillion`. Лимиты вопросов: `gemini` 256, `luna` 200 (живые HTTP 400), `ms` 150, `jev` 256; реестр и тесты синхронизированы.

> Сверено с каталогом 2026-11-22: окна `gemini` 262144, `ms` 32768, `jev` 64000, `luna` 1050000 — совпали. Максимум опций `choice` и ступеней `score` каталог не отдаёт.
>
> **Фактический лимит вопросов (замеры 2026-11-22).** Шлюз отклоняет `HTTP 400 BAD_REQUEST` запросы с 400 вопросами у `gemini` («до 256 вопросов и 400 000 символов») и с 240 у `luna` («at most 200 questions»). Для одного вопроса на элемент это ≤256/≤200 элементов на запрос, для двух — ≤128/≤100. `MODEL_REGISTRY` синхронизирован 2026-11-23: **256** у `gemini` и **200** у `luna`; тест `registry.test.ts` проверяет, что план батча не превышает лимит. Детали: [benchmarks](../verification/benchmarks-2026-11-22.md).

### Специфические особенности моделей, которые учитывает ядро
1. **Алфавитная сортировка ключей `choice` в `gemini` и `gemini2`:** перед отправкой в модель Google сортирует ключи вариантов по алфавиту. Заглушка `none_of_the_above` окажется первой и перетянет вероятности. Линтер рубрик предупреждает об этом и рекомендует ключ `other`.
2. **Обрезка `noul` в `gemini` (Decision 1) до `[0.01, 0.99]`:** условия в фильтрах вида `prob > 0.99` или `prob < 0.01` для `gemini` никогда не сработают — пороги для `gemini` держать внутри `(0.01, 0.99)`. У `gemini2` (Decision 2) диапазон полный `[0, 1]` (в Step 0 наблюдались значения ниже `0.01`), поэтому не переносить этот зажим на него.
3. **Двойной потолок `jev`:** батчер проверяет оба ограничения — `tokens(state) + tokens(single_question) <= 32K` и `tokens(state) + sum(tokens(all_questions)) <= 64K`. Заголовок `TypeSafe-Danger-Zone-Long-Context: true` в MVP по умолчанию выключен (чуть снижает скорость и точность).
4. **Несопоставимость порогов между моделями:** вероятность `0.80` в `jev` и `0.80` в `gemini` или `ms` могут соответствовать разной строгости. При смене модели пороги отсечения нужно перекалибровывать через `decide_query` (`action: "compare"`).
5. **`gemini2` (Decision 2):** `noul` в `[0, 1]`; `score.confidence` spread-aware и не равен `p_max`; нативный Google ответ не содержит поля `model`; медиа доступно на Google и OpenRouter, на Polza `supportsMedia: false` до живого probe. Нормативные правила диапазонов — в `contracts.md` §4.

---

## 4. Подсчёт токенов, упаковка батчей и отказоустойчивость

### Быстрая оценка токенов (`tokenizer.ts`)
Для MVP не подключаются тяжёлые бинарные токенизаторы. Используется консервативная оценка с запасом:
* Для текста с долей кириллицы/кода `> 20%`: `Math.ceil(chars / 2.2)`.
* Для преимущественно латиницы: `Math.ceil(chars / 3.0)`.
* К каждому запросу прибавляется служебный overhead **`+280` токенов**.
* Безопасный потолок окна для планировщика: **`Math.floor(context_window * 0.80)`** (20% буфер на JSON-обёртку и погрешность оценки).
* После ответа API в SQLite записываются реальные цифры из `usage.input_tokens`, а для медиа — разбивка `input_tokens_by_modality`.
* Замеры 2026-11-22 на 100 реальных шагах (skeleton, кириллица/код, коэффициент 2.2): оценка выше фактического `input` на **+0.2%** (`luna`) … **+46.8%** (`ms`); латинский путь 3.0 не измерялся. Буфер 0.80 и overhead +280 остаются страховкой. Детали: [benchmarks](../verification/benchmarks-2026-11-22.md).

### Медиа-токенизатор (`tokenizer.ts`)

Калибровка 2026-12-17 по живым замерам [Step 0 multimodal full](../verification/step0-multimodal-full-2026-12-17.md):
* **Изображение (300×300 PNG):** `low=256`, `medium=529`, `high=1089`, `ultra_high=2209` токенов; `resolution` не задан → консервативно `high=1089`. Для URL-картинки неизвестного размера — запас `×1.25` (`URL_IMAGE_CONSERVATIVE_FACTOR`).
* **Видео:** `low=64` ток/кадр, `high=256`, `medium=160` (линейная интерполяция); `fps` по умолчанию 1. Длительность окна: `end_offset - start_offset`, иначе `end_offset` или `durationSec - start_offset`. `content_layers` (legacy `layers`) задаёт слои `frames`/`audio`.
* **Аудио:** standalone `audio/wav`/`audio/l16` ~30.3 ток/с (оценка **31 ток/с**); аудиодорожка в видео — верхняя граница **52 ток/с** (`AUDIO_TOKENS_PER_SECOND`).
* **PDF:** `page_image` — **260/532/1080** ток/стр. (`low/medium/high`); `page_text` не даёт image-токенов (0); `page_options.content_layers` приоритетнее legacy `layers`; число страниц — `page_options.start_page/end_page` или `pages`/`pageCount`.
* **Preflight:** `ultra_high` для video/pdf отклоняется `unsupported_capability` до оценки/сети; `image ultra_high` допустим на Google и оценивается 2209 токенов.
* **Бюджет:** `estTokens(text) + estimateMediaTokens(parts) + 280 <= Math.floor(context_window × 0.80)`. Фактические токены после ответа сверяются с `usage`; у Google есть `input_tokens_by_modality`, у OpenRouter — только суммарный `input_tokens`.

### Вынос общих правил (`guide`) в `state`
В матрице `100 элементов × 10 вопросов = 1 000 вопросов` повторение описания критерия на 150 токенов внутри каждого вопроса сожжёт 150 000 лишних токенов.
Поэтому батчер собирает `state` по шаблону:
```text
## Справочник правил оценки
<rubric.guide>

## Данные для оценки
[ITEM id="step_001"]
...
[/ITEM]
[ITEM id="step_002"]
...
[/ITEM]
```
А в `questions` генерируются короткие формулировки со ссылкой на конкретный `id`:
* Ключ вопроса в API: `${item_id}__${question_id}` (если `item_id` содержит спецсимволы, используется внутренний безопасный индекс `i0001__q01` с обратной таблицей соответствия).
* Текст `instructions`: `"Для элемента [step_001]: <question.instructions>"`.

### Алгоритм нарезки батчей (`batcher.ts`)
Для режима `scope: "per_item"`:
1. Вычисляем `questionsPerItem = Object.keys(rubric.questions).length`.
2. Вычисляем потолок элементов по числу вопросов: `maxItemsByCount = Math.floor(model.maxQuestions / questionsPerItem)`. Если `questionsPerItem > model.maxQuestions` — один элемент дробится по группам вопросов.
3. Жадно набираем элементы в текущий батч, пока выполняются три условия:
   * `batchItems.length < maxItemsByCount`;
   * `estTokens(guide + batchItems) + estTokens(allBatchQuestions) + 280 <= safeRequestLimit`;
   * `estTokens(guide + batchItems) + estTokens(maxSingleQuestion) + 280 <= safePerQuestionLimit`.
4. Если один одиночный элемент сам по себе не помещается в `safePerQuestionLimit`, он не добавляется в батч, а помечается в БД как `skipped_too_large`.
5. Батчи выполняются с ограниченным параллелизмом (`DECIDE_MAX_CONCURRENCY`, по умолчанию `4`).
6. **Медиа-правило `per_item`:** для `audio`, `video` и `pdf` строго **1 файл = 1 батч** (элемент не смешивается с другими элементами и не упаковывается в матрицу `N×M`); батчи идут с тем же лимитом параллельности `DECIDE_MAX_CONCURRENCY`. Изображения в `per_item` оцениваются как отдельные элементы (по одному файлу на элемент); пачка кадров — сценарий `whole`.

### Батчинг медиа в `scope: "whole"`
* В одном запросе — **один медиафайл** (аудио/видео/PDF) или **пачка кадров** (изображений) + до `maxQuestionsPerRequest` вопросов (для `gemini2` на Google — до **1000**). Если вопросов больше лимита, делить на группы вопросов, не разрезая медиафайл; `guide` и текстовый контекст передаются один раз в первом текстовом блоке.
* Токен-бюджет: `estTokens(guide + questions) + estimateMediaTokens(parts) + 280 <= safeRequestLimit` (для Google/OpenRouter `gemini2` — `Math.floor(262144 × 0.80)`). Если один медиафайл с вопросами не влезает в окно/лимит размера — `skipped_too_large` (по токенам) или `media_too_large` (по байтам) до сети; медиа не дробится на части автоматически.
* Google: видео/крупные файлы загружаются через Files API на батч; `uri` живёт только на время запроса, `files.delete` гарантируется в `finally`; для `per_item` один файл — одна загрузка/одно удаление.
* OpenRouter: медиа сериализуется в верхнеуровневый массив `state`; PDF поддерживается блоком `type:"file"` с data-URI (без `page_options`/`resolution`), `resolution` кроме подтверждённого `detail:"low"`, `fps`, `start_offset`/`end_offset`, `content_layers` и URL отсекаются preflight `unsupported_capability` до сети. Размер inline base64 проверяется до кодирования (`media_too_large`).

### Политика повторов и бинарное деление при `HTTP 400`
* **`HTTP 429`, `502`, `503`, `504`, сетевой таймаут:** до 3 повторов с экспоненциальной задержкой (`1s`, `3s`, `7s` + случайный джиттер).
* **`HTTP 400` (`content_blocked` / `safety`):**
  * Если в батче `> 1` элемента — батч рекурсивно делится на две равные половины, и обе половины запускаются заново.
  * Когда в упавшем батче остаётся ровно `1` элемент — он записывается в SQLite со статусом `safety_blocked` (и никогда не подменяется вероятностью `0.01`).
  * Остальные элементы прогона завершаются штатно.

> Ошибка схемы приходит как `error.code=BAD_REQUEST`, `detail.error_type=bad_request`, а не как safety-блокировка. Такой 400 не делится и не ретраится: это ошибка контракта. Проверено 2026-11-22.

---

## 5. План расширения провайдеров и моделей (после MVP)

Благодаря интерфейсу `DecisionProvider` расширение не затрагивает ни MCP, ни SQLite, ни рубрики:
1. **Добавление новой модели на Polza AI / OpenRouter** (например, `liquid/d1`, `perplexity/pplx-decider-v1.2`, `cloudflare/clef-flash`, `parallel/decisions-fast`): достаточно дописать одну запись в `MODEL_REGISTRY`.
2. **Добавление прямого OpenAI (`POST /v1/decisions`):** новый класс `OpenAIDecisionsProvider`, который переводит `bool -> predicate`, словарь `questions` в массив с полем `name`, подключает `prompt_cache_key` (TTL 30 мин) и нативную передачу `function_call` / `function_call_output`.
3. **Нативный Google Decisions API (`gemini2` / `gemini-decision-2`):** класс `GoogleDecisionsProvider` реализован по фактам Шага 0 и E2E (см. §2 и [отчёт](../verification/step0-gemini-d2-2026-12-16.md)); `gemini-decision-1` на Polza/OpenRouter остаётся через `SystemOneProvider`. Ветка Polza для `google/gemini-decision-2` включается только после появления модели и живого probe.
4. **Добавление локального инференса (`Clef-flash`, `Strands Decider 2B`):** новый класс `LocalSystemOneProvider`, указывающий на локальный сервер (например, `http://localhost:8000/v1/systemone`).
