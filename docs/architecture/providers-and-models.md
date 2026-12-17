# 03. Провайдеры (Google AI Studio / Polza AI / OpenRouter), модели, мультимедиа и батчинг

## 1. Единый интерфейс провайдера (`DecisionProvider`)

Чтобы подключать прямые API (Google Decisions API, OpenAI `/v1/decisions`, TypeSafe AI) и локальные модели без переписывания ядра, все сетевые вызовы скрыты за одним интерфейсом:

```ts
export interface ProviderBatchRequest {
  modelAlias: ModelAlias;
  /** Текстовый state: guide и текстовые элементы с якорями. */
  state: string;
  /** Медиа-части батча: только пути/метаданные и contentHash, без base64 (contracts.md §2). */
  media?: ContentPart[];
  questions: Record<string, QuestionDef>;
  extraHeaders?: Record<string, string>;
}

export interface ProviderBatchResponse {
  answers: Record<string, NormalizedAnswer>;
  rawAnswers: Record<string, unknown>;
  usage: {
    inputTokens: number;
    outputTokens: number; // у decision-моделей обычно 0
    costRub?: number;
    costUsd?: number;
  };
  latencyMs: number;
  responseModel: string | null;
}

export interface DecisionProvider {
  readonly name: ProviderName | string;
  decide(req: ProviderBatchRequest): Promise<ProviderBatchResponse>;
  fetchCatalog(): Promise<CatalogModelInfo[]>;
}
```

Текстовые шлюзы **Polza AI** и **OpenRouter** обслуживает **`SystemOneProvider`**, параметризованный профилем шлюза; для OpenRouter он расширяется мультимодальным массивом `state`. Нативный **Google AI Studio Decisions API** обслуживает отдельный **`GoogleDecisionsProvider`**. Ядро передаёт адаптерам `ContentPart[]` с путями/метаданными без base64; адаптер сам читает файл на границе сети и выбирает inline base64 или Files API.

**Мультипровайдерный MCP и выбор шлюза.** MCP-сервер (`src/servers/mcp.ts`) держит ленивый `ProviderPool` — `Map<ProviderName, DecisionProvider>` для одной сессии: адаптер создаётся при первом живом вызове этого шлюза и переиспользуется дальше. Явный `provider` в `decide_run` выбирает шлюз по ключу из `.env` (`POLZA_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`); если ключа нет, возвращается `provider_not_configured` с именем переменной (без значения ключа). Без `provider` действует `DECIDE_PROVIDER`. Если `model` не поддерживается дефолтным шлюзом, движок не переключает шлюз молча: это `provider_mismatch`; если ровно один другой настроенный шлюз поддерживает модель, сообщение содержит подсказку передать `provider: "<alt>"`. `decide_models` возвращает `configured_providers` и записи всех настроенных шлюзов с полем `provider`; `provider_mismatch` возникает только когда запрошенная модель действительно не поддерживается выбранным шлюзом.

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
| **Мультимодальность** | Для `google/gemini-decision-2` — `supportsMedia: false` до появления модели и живого probe; текст — как раньше | Для `google/gemini-decision-2` — `supportsMedia: true` по контракту, но живой probe **NOT RUN** (нет ключа) | `supportsMedia: true`: изображения, аудио, видео, PDF; в Step 0 подтверждены image/audio/video, PDF — docs-only NOT RUN |

### `GoogleDecisionsProvider` (факты Шага 0, 2026-12-16)

Проверено живым прогоном `google-genai` 3.9.0 с `api_version="v1beta"` на модели `gemini-decision-2`; сырые ответы — в `fixtures/google-gemini-d2-*.json`, отчёт — [Шаг 0 — Gemini Decision 2](../verification/step0-gemini-d2-2026-12-16.md).

* **Запрос:** `POST .../v1beta/decisions`, тело `{ model: "gemini-decision-2", input, questions }`. `questions` — словарь; `bool -> noul`, `choice.options -> criteria`, `score.levels -> criteria` (как в `SystemOneProvider`).
* **`input`:** для текста — строка; для медиа — массив типизированных блоков в верхнем уровне. Плоский `data` (base64 строкой, **без** префикса `data:` и **без** `inline_data`), точный `mime_type` обязателен:

```json
[
  { "type": "text", "text": "Answer the questions about the attached image." },
  { "type": "image", "data": "<base64>", "mime_type": "image/png", "resolution": "low" },
  { "type": "audio", "data": "<base64>", "mime_type": "audio/wav" }
]
```

* **Видео:** через Files API `uri` (не inline base64 в Step 0) + `resolution` + `processing: { "type": "static", "content_layers": ["frames", "audio"], "fps": 2 }`. Файл загружается через `client.files.upload`, ожидается `state == ACTIVE`; `uri` подставляется в блок `video`. В Step 0 исходный AV1/AAC MP4 544 983 байт принят без транскодирования (4137 входных токенов: text 356, image/кадры 2688, audio 1093).
* **PDF (по документации, в Step 0 НЕ проверялся):** блок `{ "type": "document", "data"|"uri", "mime_type": "application/pdf", "resolution", "processing": { "type": "static", "page_options": { "content_layers": ["page_text"|"page_image"], "start_page", "end_page" } } }`; значения `page_text`/`page_image` и диапазон страниц — из пакета заметок `gemini-decision-2` (03-multimedia-and-cost-tuning), в контракте ядра это `layers` и `pages` источника `media`. До живого замера PDF считать docs-only.
* **Ответ:** только `answers` и `usage`; поля `model` в сыром JSON **нет** -> `responseModel: null`. `usage` содержит `total_tokens`, `total_input_tokens`, `total_output_tokens` и `input_tokens_by_modality: [{ modality, tokens }]` (выход всегда 0 в Step 0).
* **Стоимость:** поля `cost` нет. Адаптер считает `costUsd = total_input_tokens / 1_000_000 × $0.10 + total_output_tokens / 1_000_000 × $0`; `input_tokens_by_modality` сохраняется в метаданных для аудита/калибровки токенизатора.
* **Files API cleanup:** удаление обязательно в `finally` после каждого батча. После `files.delete` последующий `files.get` в Step 0 вернул `ClientError` **HTTP 403 `PERMISSION_DENIED`** с формулировкой «or it may not exist», а не 404; адаптер считает такой 403 подтверждением удаления (или проверяет `files.list`, что файла с `display_name` нет). Успешный `files.delete` + отсутствие файла в списке — критерий очистки.
* **Ошибка MIME:** `HTTP 400` с `{"error":{"message":"Unsupported mime_type 'application/octet-stream' ...","code":"invalid_request"}}` (SDK `BadRequestError`). Это `invalid_mime_type`/`bad_request` — ошибка контракта, не `safety_blocked`; батч не делится и не ретраится. Других кодов safety в Step 0 не наблюдалось.
* **Приватность:** на **free tier Google AI Studio** данные могут использоваться для улучшения продуктов — для приватных и медицинских файлов использовать платный тариф. В Google Cloud Preview производные медиа-токены кэшируются в памяти проекта до 24 часов (`disableCache` в Preview не отключает); учитывать при строгом zero data retention. Источник: пакет `gemini-decision-2` (README/03) и [Step 0](../verification/step0-gemini-d2-2026-12-16.md).
* **Фактический E2E через `DecisionEngine` (2026-12-16):** `dry_run` (0 HTTP) против live — image `per_item` 639 → 395 токенов, audio `per_item` 1483 → 828, video `whole` (Files API, `fps:2`, `layers:["frames","audio"]`) 4531 → 4074; итого live 5297 входных / 0 выходных, `costUsd = $0.0005297`. `decide_query` `filter`/`inspect` прошли, `inspect` вернул метаданные без base64/байтов; видеофайл удалён из Files API (post-delete GET — 403, `files.list` — 0 файлов).

### `SystemOneProvider`: мультимодальный `state` на OpenRouter

Для **OpenRouter** (`google/gemini-decision-2`, если `supportsMedia: true`) общий вход передаётся в верхнеуровневом массиве `state`; медиа-блоки лежат только в этом массиве (не внутри вложенных объектов и не в `instructions`):

```json
{
  "model": "google/gemini-decision-2",
  "state": [
    { "type": "text", "text": "Check this edited clip before export." },
    { "type": "image_url", "image_url": { "url": "data:image/png;base64,<base64>", "detail": "low" } },
    { "type": "input_audio", "input_audio": { "data": "<raw base64 без data:>", "format": "wav" } },
    { "type": "video_url", "video_url": { "url": "data:video/mp4;base64,<base64>" } }
  ],
  "questions": { "has_audio_clipping": { "type": "noul", "instructions": "Does the audio have noticeable clipping or distortion?" } }
}
```

* `input_audio.data` — **сырой base64 без префикса `data:`**; `format` брать из MIME (`wav`, `mp3`, `m4a`, `aac`, `flac`, `ogg`, `opus`, `webm`, ...).
* `video_url.url` — `data:video/mp4;base64,...` или публичный `https://` URL; `image_url.image_url.detail` — `low`/`high` (не `resolution`). Все медиа-блоки — в верхнем уровне `state`, иначе `400` (по документации OpenRouter).
* **Ограничения OpenRouter:** OpenRouter-ветка адаптера **отклоняет PDF, а также видео с явными `fps` или `layers`, кодом `unsupported_media_for_provider` до сети** (не игнорирует молча). Google-специфичные `processing.fps`, `layers`/`page_options` PDF и Files API `uri` в `state` не передаются.
* **Статус проверки:** живой probe `google/gemini-decision-2` через OpenRouter **NOT RUN** — `OPENROUTER_API_KEY` в `.env` не задан (2026-12-16). Текст/картинка/аудио/видео через OpenRouter не подтверждены; адаптер реализован и покрыт офлайн-стабами, но медиа-ветку OpenRouter считать неподтверждённой до отдельного probe и отчёта.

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
| **ID на Polza** | `google/gemini-decision-2` (до появления и живого probe — только текст, медиа `supportsMedia: false`) |
| **Окно контекста** | 262 144 токена |
| **Макс. вопросов на запрос** | до **1000** на Google (docs; OpenRouter/Polza до отдельного probe не заявлять как проверенный потолок) |
| **Поддержка медиа** | `supportsMedia: true` для `google` и `openrouter`; `false` для `polza` до живого probe |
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
Оценка медиа строится на реальных замерах Шага 0 (2026-12-16, `gemini-decision-2`) и консервативных документальных значениях; для неизвестных форматов/настроек оценка обязана быть верхней, а не занижать бюджет:
* **Изображение:** `low` ≈ **256** токенов, `medium` ≈ **529** токенов (замер на кадре 300×300 PNG; текст вопросов в том же запросе считался отдельно — 253 токена). `high`/`ultra_high` в Step 0 не измерялись — до калибровки считать консервативно по документации/большему значению и помечать оценку как непроверенную.
* **Аудио (сырое, без STT):** ≈ **30–52 ток/с** — в Step 0 WAV 16 кГц mono дал 640 токенов за 21.13 с (~30.3 ток/с), а аудиодорожка AAC в видео — 1093 токена за 21.13 с (~51.7 ток/с). Для планировщика брать верхнюю границу диапазона **52 ток/с** (или 30–52 с явным выбором по измерению; консервативно 52).
* **Видео:** кадры `low` ≈ **64 ток/кадр** (замер: 21.13 с × 2 fps = 42.26 кадра, 2688 токенов image → ≈63.6/кадр; документация Google для видео `low`/`medium` даёт ~70/кадр, `high` ~280/кадр — брать 70/280 как консервативную оценку). Формула: `ceil(duration_sec × fps) × frame_tokens(resolution)`; если в `layers` есть `audio`, добавить `duration_sec × audio_rate` (30–52 ток/с), если `layers` только `audio` — кадры не считать. `fps` по умолчанию 1, диапазон `(0, 24]`; `resolution` — `low`/`medium`/`high`.
* **PDF:** по `processing.page_options` (`layers` = `page_text`/`page_image`, `pages` = диапазон страниц). Документация Google даёт ~**266 токенов/стр.** для `resolution: "low"` и ~**520 токенов/стр.** для `medium` при обоих слоях; выбирать оценку по выбранным `layers` (текстовый слой — как текст, страничный — как изображение/консервативный page-image тариф), число страниц — из `pages`/метаданных PDF. В Step 0 PDF не проверялся — пометить docs-only до живого замера.
* **Общий бюджет:** `estTokens(text) + estimateMediaTokens(parts) + 280 <= Math.floor(context_window * 0.80)`. После ответа сверять оценку с фактическими `usage.total_input_tokens` и `input_tokens_by_modality`; без `estimateMediaTokens` медиа-батч не отправляется (иначе возможен `bad_request` по окну).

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
* OpenRouter: медиа сериализуется в верхнеуровневый массив `state`; `processing.fps`, `layers`/`page_options` и Files API `uri` недоступны — при явной неподдерживаемой настройке `unsupported_media_for_provider` до сети. Размер inline base64 проверяется до кодирования (`media_too_large`).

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
