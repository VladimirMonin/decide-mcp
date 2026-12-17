# 06. Базовые кейсы использования и паттерны из кукбуков разработчиков

Документ объединяет проверенные паттерны из официальной документации **TypeSafe AI (Jev)**, **Google (`gemini-decision-1`)**, **OpenAI Decisions API (`gpt-6-luna`)** и **Microsoft (`Microsoft-Decision-1.1`)** и показывает, как они реализуются через MCP-инструменты `decide_run`, `decide_query` и `decide_models`.

---

## Часть I. Фундаментальные паттерны вендоров

### Паттерн 1. Трёхзонный гейтинг (TypeSafe AI / Jev)
**Откуда:** базовый гайд TypeSafe AI — запрещается принимать критичные решения по одному жёсткому порогу `0.5`.
**Механика:**
* `prob >= 0.90` — **зелёная зона** (действие или классификация принимается автоматически).
* `prob <= 0.10` — **красная зона** (надёжно отбрасывается).
* `0.10 < prob < 0.90` — **серая зона** (передаётся на разбор большой рассуждающей модели System Two или человеку).
**Применение в `decide-mcp`:** после `decide_run` агент через `decide_query` (`action: "filter"`) забирает на ручной/System-Two разбор только элементы из серой зоны (или выше верхнего порога), экономя 80–90% контекста.
**Оговорка безопасности (Prompt Injection):** для финансовых операций, удаления данных или прав доступа даже `prob >= 0.99` от одной decision-модели недостаточно — из-за однопроходной архитектуры злоумышленный текст во входе может сдвинуть вероятности. В таких ветках decision-модель используется только как маршрутизатор на проверку.

### Паттерн 2. Последовательное сужение / Воронка Coarse-to-Fine (TypeSafe AI + Google)
**Откуда:** документация TypeSafe (`sequential narrowing`) и гайды Google по упаковке до 1 000 вопросов в один запрос `gemini-decision-1`.
**Механика:** вместо того чтобы прогонять 500–1 000 объектов через 15 сложных вопросов (дорого и долго), матрицу раскладывают в каскад:
1. **Широкий скрининг (`N × 1`):** 1 дешёвый `score` (или `bool`) на каждый элемент в сжатом виде (`skeleton`).
2. **Глубокий разбор (`K × M`):** только топ-`K` финалистов (15–150 шт.) получают полную проекцию данных и 5–12 ортогональных вопросов.
3. **Сравнительный шортлист (опционально):** когда осталось `<= 20` кандидатов (ниже порога деградации `choice` ~50 опций), одним финальным `choice` можно напрямую сравнить финалистов и выбрать топ-1.

### Паттерн 3. Композитный скоринг вместо одного размытого вопроса (Composite Scoring)
**Откуда:** общая рекомендация по проектированию рубрик System One API.
**Проблема:** вопрос «Насколько критичен этот баг/файл?» плохо калибруется — модель смешивает разные критерии в непредсказуемых пропорциях.
**Решение:** в одном батче задаются 3–4 конкретных атомарных вопроса (например, `affects_prod`, `has_workaround`, `data_loss_risk`, `missing_tests`), а итоговый рейтинг считается формулой с весами на стороне клиента (или фильтрами `decide_query`). Веса и приоритеты можно менять мгновенно без переписывания рубрики и повторных вызовов API.

### Паттерн 4. Спекулятивный веер (Speculative Fan-Out)
**Откуда:** паттерн обхода изоляции вопросов внутри одного запроса.
**Проблема:** вопросы в одном батче не видят ответов друг друга. Если вопрос Б логически нужен только при `да` на вопрос А, наивный подход требует двух последовательных HTTP-запросов.
**Решение:** если задержка второго сетевого раунда (~1 сек через прокси) дороже лишних 100–200 входных токенов, выгоднее положить в первый же вызов `decide_run` вопросы для всех веток сразу, а в `decide_query` отфильтровать неактуальные ветки по значению вопроса А.

### Паттерн 5. Вынос справочника в `state` + якорь `other` (Google `gemini-decision-1`)
**Откуда:** документация Google по матрицам `N × M` без контекстного кэширования.
**Механика:**
* Все длинные определения правил кладутся **один раз** в `rubric.guide` (ядро вставляет их в шапку `state`).
* В каждом `choice` запасная категория называется строго `other`, чтобы при алфавитной сортировке ключей внутри Gemini она уходила в конец и не перетягивала вероятности.

### Паттерн 6. Скользящее окно по переходам `state -> tool_call` (Microsoft `Microsoft-Decision-1.1`)
**Откуда:** штатный паттерн Microsoft (включая бенчмарк When2Call) под компактное окно 32K токенов.
**Механика:** вместо загрузки всей длинной сессии целиком берётся целевой шаг вызова инструмента и узкое окно соседних сообщений (`context_window: 2`), а в `choice` допускается явный вариант отказа (`cannot tell` / `other`), если из локального окна причина не видна.

### Паттерн 7. Кэширование префикса длинной сессии (OpenAI `gpt-6-luna`) *(задел на прямой адаптер v2)*
**Откуда:** спецификация OpenAI `/v1/decisions` (`prompt_cache_key`, `prompt_cache_breakpoint`, TTL 30 мин) и нативные `function_call` / `function_call_output`.
**Механика:** один раз фиксируется длинный контекст (до 1.05M токенов), после чего поверх него прогоняются последовательные волны до 400 вопросов со скидкой на чтение кэша. В MVP через `/v1/systemone` используется огромное окно `luna` для длинных модулей, а явный `prompt_cache_key` подключается в v2-адаптере `OpenAIDecisionsProvider`.

### Паттерн 8. Страховка `box` через Companion Noul и тайлинг (TypeSafe AI / Jev 1.14) *(справочно для v2)*
**Откуда:** гайд TypeSafe по визуальной локализации (отложено за рамки текстового MVP, но важно для будущих проверок скриншотов UI):
1. **Companion Noul:** `box` всегда возвращает координаты, даже если объекта нет — в тот же запрос обязательно ставится `bool` (`noul`) «Есть ли объект X?».
2. **Множественность:** рядом ставится `choice` (`none`, `one`, `several`); при `several` кадр режется на сетку.
3. **Двухпроходный тайлинг:** мелкие детали (20–30 px на 4K) сначала локализуются по сектору через `choice`, затем `box` вызывается на кропе тайла; если `confidence < 0.6`, к рамке добавляется отступ `PAD = 0.05`.

---

## Часть II. Базовые прикладные кейсы для `decide-mcp`

### Кейс 1. Аудит кодовой базы, логирования и тестов
**Задача:** быстро прочесать 50–300 файлов проекта перед релизом или рефакторингом, найти проглоченные ошибки, слепые места в логах и критичную логику без тестов.
* **Модель:** `jev` (дёшево и точно по коду) или `gemini` (если файлов очень много).
* **Источник:** `glob` (`"src/**/*.{ts,py}"`).
* **Рубрика:** `code_review_and_logs.json` (паттерн Composite Scoring: `swallowed_errors`, `missing_critical_tests`, `risky_implementation`, `log_quality` `score 0..3`, `main_debt` `choice`).
* **Рабочий цикл агента:**
  1. `decide_run` с `dry_run: true` — проверить, что не зацепили лишние папки и оценить токены.
  2. `decide_run` (`dry_run: false`) — получить сводку по `main_debt` и топ-15 проблемных файлов.
  3. `decide_query` (`action: "filter"`) — отдельно выгрузить все файлы, где `swallowed_errors >= 0.80` или `log_quality <= 1.0`.
  4. Агент открывает только отобранные 8–10 файлов и предлагает точечные исправления.

### Кейс 2. Быстрый триаж прикладных логов (Log Triage)
**Задача:** разобрать дамп из 500–2 000 строк/записей ошибок после падения на проде, отделить одноразовый шум от критичных сбоев и разложить их по подсистемам.
* **Модель:** `gemini` (до 1 000 записей за 1 вызов).
* **Источник:** `jsonl` (или `file` с `mode: "lines"`).
* **Рубрика:** `logs_triage.json` (`severity` `score 0..3`, `is_actionable` `bool`, `is_transient_noise` `bool`, `subsystem` `choice` с `other`).
* **Рабочий цикл агента:**
  1. `decide_run` прогоняет весь лог (при наличии «грязных» строк срабатывает автоделение батча пополам на `HTTP 400`).
  2. `decide_query` (`action: "aggregate"`) показывает, какая подсистема дала больше всего критичных ошибок.
  3. `decide_query` (`action: "inspect"`) с `context_window: 3` вытаскивает топ-5 инцидентов с соседними строками лога до и после падения.

### Кейс 3. Четырёхэтапная воронка анализа сессий агента (1 000+ шагов)
**Задача:** найти системные дыры в инструкциях и описаниях инструментов по длинным логам агента (включая многословный `reasoning` моделей DeepSeek / Qwen).
* **Этап 1 (Скрининг скелета):** `decide_run` на `gemini`, `source: jsonl (projection: "skeleton", prefilter_tags: true)`, `rubric: agent_funnel_stage1.json`. Отсекаем ~85% нормы.
* **Этап 2 (Диагностика с полным reasoning):** `decide_run` на `gemini` или `jev`, `source: from_run (where: problem_score >= 1.5, context_window: 2, projection: "full")`, `rubric: agent_funnel_stage2.json`.
* **Этап 3 (Первопричины):** `decide_run` на `jev`, `source: from_run` (подтверждённые сбои Этапа 2), `rubric: agent_funnel_stage3.json` (в `guide` кладётся оглавление системного промпта и список тулов).
* **Этап 4 (Правки):** основной агент через `decide_query` (`aggregate` + `inspect`) получает 3–5 примеров на каждую топовую причину и правит промпт/docstrings.

### Кейс 4. Проверка правильности выбора инструментов агентом (When2Call)
**Задача:** проверить, не дёргает ли агент лишние инструменты и не передаёт ли кривые аргументы на коротких эпизодах.
* **Модель:** `ms` (`microsoft/microsoft-decision-1` — сильна именно на When2Call, узкое окно 32K здесь идеально).
* **Источник:** `from_run` с `context_window: 1` (только предыдущий запрос + сам вызов тула + ответ тула).
* **Рубрика:** inline-рубрика от агента с `bool` (`tool_needed`, `args_valid`) и `choice` (`tool_fit`: `exact_match`, `wrong_tool`, `redundant_call`, `cannot_tell`).

### Кейс 5. Калибровка порогов и сравнение моделей (A/B-прогон)
**Задача:** понять, какая из 4 моделей (`jev`, `gemini`, `ms`, `luna`) точнее ловит нужный класс багов на твоих данных и какие пороги для неё выставить.
* **Механика:**
  1. Берётся контрольная выборка из 20–30 характерных элементов (`text` или `jsonl` с `limit: 30`).
  2. Запускаются два `decide_run` с одинаковой рубрикой на разных моделях (например, `jev` и `gemini`).
  3. Вызывается `decide_query` (`action: "compare"`, `run_id`, `compare_run_id`).
  4. Видны точные расхождения по каждому элементу — на их основе выбираются рабочие пороги для автоматических воронок.

### Кейс 6. Прогон произвольной разовой проверки («анализ чего угодно на лету»)
**Задача:** проверить нестандартную гипотезу, под которую нет готового пресета (например: «найди все SQL-миграции с риском длинной блокировки таблиц» или «проверь 200 учебных вопросов на двусмысленность формулировки»).
* **Механика:** агент запрашивает `decide_models` (если нужно уточнить лимиты), прямо в аргументе `rubric` вызова `decide_run` собирает inline-JSON из 2–4 примитивов по правилам из [rubrics-and-funnels.md](rubrics-and-funnels.md), запускает `dry_run: true`, затем боевой прогон и разбирает топ через `decide_query`. Код инструмента при этом менять не нужно.

### Практические ограничения из боевого опыта
Подробные правила и примеры — в [rubrics-and-funnels.md](rubrics-and-funnels.md); здесь коротко перед составлением срезов:
* **Однородность `per_item`:** не смешивай разнородные файлы под одну рубрику; дели на однородные срезы, используй `choice` с `n/a` или `scope: "whole"` для связки «план + код».
* **Крупные файлы (>100 КБ):** скор по файлу целиком сглаживает локальные дефекты — бери его как приоритет/сигнал или чанкуй файл.
* **Роль инструмента:** `Decision Core` — дешёвый скоростной скринер для сжатия объёма в топ точек внимания; топ проверяется по первичке.

### Рецепт 1. Ретроспектива крупной агентской сессии (Pi v3 JSONL)
**Задача:** разобрать длинную сессию агента на системные дефекты без внешних нормализаторов и промежуточного JSONL.
**Ориентиры:** ~17 МБ / ~3 800 шагов → Stage 1 ~170 кандидатов → Stage 2 ~60 эпизодов; ≈20 с и ≈$0.38 на `gemini2`.

1. **Stage 1 — скрининг скелета:**
   - `decide_run`: `provider: "google"`, `model: "gemini2"`, `scope: "per_item"`.
   - `source`: `{ "type": "jsonl", "path": "sessions/session.jsonl", "projection": "skeleton", "prefilter_tags": true }` — Pi v3 распознаётся автоматически, base64-картинки вырезаются в `[image omitted]`.
   - `rubric`: `"agent_funnel_stage1.json"`; сначала `dry_run: true`.
2. **Отбор кандидатов:**
   - `decide_query`: `action: "filter"`, `compact: true`, `where` с `problem_score >= 1.5`.
   - Из `items[].item_id` берём цели для Stage 2.
3. **Stage 2 — полный контекст эпизодов:**
   - `source`: `{ "type": "from_run", "run_id": "<stage1_run_id>", "where": ..., "context_window": 2, "projection": "full" }`.
   - `rubric`: `"agent_funnel_stage2.json"`; цель помечена `=== TARGET ITEM [...] (EVALUATE THIS ITEM) ===`, соседи — `CONTEXT BEFORE/AFTER`.
   - Оценивается только целевой шаг; ошибка соседа не переносится на цель.
4. **Подтверждение и первичка:**
   - `decide_query`: `filter` с `compact: true` и `questions` по `bool`/`impact_severity`, затем `aggregate`.
   - `inspect` 3–5 эпизодов и сверка с оригинальной сессией.

### Рецепт 2. Многосрезовый аудит кода, тестов и логов + сверка «план vs код»
**Задача:** прогнать конкретный набор файлов из разных папок (включая `build/`) и сопоставить план подсистемы с её кодом.
**Ориентиры:** ~85 файлов / ~3 МБ на `per_item` — ≈18 с и ≈$0.10 на `gemini2`.

1. **Скрининг срезов:**
   - `decide_run`: `provider: "google"`, `model: "gemini2"`, `scope: "per_item"`.
   - `source`: `{ "type": "files", "paths": ["src/core/a.ts", "tests/a.test.ts", "build/build.py", "build/install.iss", "logs/app.log"] }` — `BASE_IGNORE` не применяется, бинарники/пропуски дают `warnings` и `items_skipped`.
   - `rubric`: `"code_review_and_logs.json"` или однородная рубрика на срез; сначала `dry_run: true`.
2. **Однородность и размер:**
   - UI-диалоги, SQL-миграции, тесты и логи оценивай отдельными прогонами или добавляй `choice` с `n/a`.
   - Файлы >100 КБ — как приоритет/сигнал или после чанкования.
3. **Топ и первичка:**
   - `decide_query`: `filter` с `compact: true`, `questions: [...]`; полный текст — только для 3–5 кандидатов через `inspect`.
   - Агент открывает отобранные первоисточники и подтверждает дефекты.
4. **Сверка «план vs код»:**
   - Если план и код подсистемы вместе помещаются в 262K контекста `gemini2`, один `decide_run` с `scope: "whole"`.
   - `source`: `{ "type": "files", "paths": ["docs/plan.md", "src/subsystem.ts"] }`; вопросы — соответствие плану и расхождения.

**Чего не делать:** не собирать временные деревья хардлинков ради `build/`, не писать внешние Python-нормализаторы Pi v3, не читать `runs.sqlite` напрямую ради компактного среза — для этого есть `files`, `jsonl_format`, `compact` и `questions`.

---

## Часть III. Мультимодальные рецепты (Gemini Decision 2 / `gemini2`)

Рецепты ниже собраны по практическим кейсам Gemini Decision 2 (PDF) и сверены с фактическими контрактами `decide-core`: `media.parts`, видеоокнами, PDF-слоями, URL-медиа, батчингом и capability-матрицей. Числа токенов — калибровка `tokenizer.ts` (Step 0), а не оценки из PDF. Все блоки `decide_run` ниже показаны с `dry_run: true`: он считает план, токены и `warnings` без сети и записи в БД; живой вызов выполняется тем же объектом с `dry_run: false` через MCP `decide_run` и помечается `[PAID]` в команде, выводе и отчёте.

**Важно про пресеты рубрик:** `rubric`-файл указывается именем файла внутри `rubrics/` — например, `"logs_triage.json"`, `"code_review_and_logs.json"`. `decide_models.presets` возвращает строки с префиксом `rubrics/...`, но `loadRubric` ищет файл именно внутри `rubrics/`, поэтому `"rubrics/logs_triage.json"` в аргументе даёт `invalid_rubric: Файл не найден`.

### III.1. Перед дорогим прогоном: `decide_models`, `dry_run`, выбор провайдера и модели

Встроенный дефолт — **`google / gemini2` (`gemini-decision-2`)**: все пять модальностей (`text, image, audio, video, pdf`), окно 262K, до 1000 вопросов на Google по docs. Иерархия выбора: явные `provider`/`model` в вызове → ENV `DECIDE_PROVIDER`/`DECIDE_MODEL` (legacy `DECIDE_DEFAULT_MODEL` ниже приоритетом) → `.env`/конфиг → встроенный дефолт. Пустые/пробельные ENV считаются незаданными. `model` принимает алиас (`gemini2`) или provider model ID (`gemini-decision-2`, `google/gemini-decision-2`).

Бесплатный паспорт моделей, провайдеров, capability-матрицы и пресетов:

```json
{
  "refresh_catalog": false
}
```

CLI только показывает дефолт, статусы провайдеров и capability-матрицу; оценку он не запускает и платных вызовов не делает:

```bash
node dist/cli/decide.js --json
node dist/cli/decide.js --matrix --json
node dist/cli/decide.js --provider=openrouter --model=gemini2 --matrix --json
```

Правила переключения и ошибки до сети:

* Явный `provider` (`google` | `openrouter` | `polza`) выбирает шлюз по ключу из `.env` (`GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `POLZA_API_KEY`). Нет ключа — `provider_not_configured` с именем нужной переменной (без значения ключа).
* Модель не поддерживается выбранным шлюзом — `provider_mismatch` с подсказкой; молчаливой смены шлюза нет.
* Неподдерживаемая модальность, `resolution`, `fps`, `page_options`, URL или фича — `unsupported_capability` до `dry_run` и сети; в ошибке есть `feature`, `provider`, `model`, `model_alias`, `supported_providers`.
* **Polza:** у `google/gemini-decision-2` в матрице `modalities=[]` и все features `false` (модели нет). Не стройте рецепты для `gemini2` на Polza; остальные модели Polza текстовые (`supportsMedia=false`).
* **OpenRouter:** `provider: "openrouter"`, `model: "gemini2"` (ID `google/gemini-decision-2`), но строго: image только `resolution: "low"` (`detail:"low"`), audio только `wav/x-wav/wave`, PDF — plain `type: "pdf"` без `page_options`/`resolution`/`pages` (адаптер передаёт его блоком `type:"file"` с data-URI), видео без `resolution`/`fps`/offsets/`content_layers`, URL/YouTube/telephony запрещены, `mixed_resolution_per_part=false`. Неподтверждённые поля отсекаются preflight `unsupported_capability` (адаптерный fallback — `unsupported_media_for_provider`).
* **Google-only мультимодальные возможности:** `ultra_high` для image; `resolution`/`fps`/`content_layers`/offsets для видео; `page_options`/`resolution` для PDF; HTTPS-картинка и YouTube-видео по URL; telephony `audio/l16` с `sample_rate`/`channels`.

Перед живым прогоном всегда проверяйте `dry_run` (`plan.batches`, `plan.estimated_tokens`, `warnings`); у `dry_run` `run_id: null` и `stats.provider_meta: null`. Живой Google-прогон считает `cost_usd` по `$0.10 / 1M` входных токенов, `$0` выходных; у OpenRouter/Polza стоимость берётся из ответа шлюза и видна в `stats.provider_meta`.

### III.2. Смешанный `media.parts`: порядок чередования сохраняется как во входе

`source.parts` — один упорядоченный элемент. Части `text → image → text → image` идут в модель ровно в этом порядке: ядро не сортирует текст перед медиа и не склеивает части. При `parts` верхнеуровневые `kind`, `resolution`, `fps`, `layers`, `content_layers`, `pages`, `page_options`, `start_offset`, `end_offset`, `sample_rate`, `channels` **запрещены** — все настройки задаются на каждой части. Legacy-режим (`path`/`paths`/`url`/`urls` без `parts`) в `scope: "whole"` склеивает текст в начало state и затем плоский список медиа (text→media); если порядок чередования важен, используйте только `parts`. Для `per_item` mixed-элемент также изолируется как отдельный медиаэлемент.

Пример: pre/post-flight визуальный QA инфографики — JSON-промпт текстом, обзорный кадр `low`, затем крупный план `ultra_high` (mixed resolution подтверждён на Google; OpenRouter его отклоняет и принимает image только `low`):

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "media",
    "parts": [
      {
        "type": "text",
        "text": "JSON-промпт инфографики: заголовок «Аналитика», два персонажа, правая рука поднята, левая держит планшет; внизу мелкая подпись."
      },
      {
        "type": "image",
        "path": "samples/infographic/overview.png",
        "resolution": "low"
      },
      {
        "type": "text",
        "text": "Крупный план области с кириллическим заголовком и руками персонажа:"
      },
      {
        "type": "image",
        "path": "samples/infographic/closeup.png",
        "resolution": "ultra_high"
      }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "infographic_visual_qa_v1",
    "guide": "Оценивай комплекс как единый набор: JSON-промпт, обзорный кадр low и крупный план ultra_high. Не выдумывай объекты, которых нет на изображениях.",
    "questions": {
      "has_anatomy_glitches": {
        "type": "bool",
        "instructions": "Есть ли на изображениях лишние конечности, сросшиеся пальцы или явные анатомические артефакты?",
        "true_description": "Видна лишняя конечность, 6–7 пальцев, сросшиеся пальцы или искажённое тело.",
        "false_description": "Анатомия персонажей естественна, лишних конечностей нет."
      },
      "has_cyrillic_glitches": {
        "type": "bool",
        "instructions": "Есть ли искажённые, нечитаемые или псевдокириллические символы?",
        "true_description": "Буквы поплыли, заменены бессмысленными глифами или не читаются.",
        "false_description": "Кириллический текст читаемый и без искажений."
      },
      "prompt_adherence": {
        "type": "score",
        "instructions": "Насколько изображение реализует ключевые требования JSON-промпта?",
        "levels": [
          "Полностью не соответствует промпту",
          "Реализована малая часть требований",
          "Большинство ключевых требований реализовано",
          "Полностью соответствует промпту"
        ]
      },
      "main_defect": {
        "type": "choice",
        "instructions": "Какой главный дефект исправлять первым?",
        "options": {
          "anatomy": "анатомия или лишние конечности/пальцы",
          "cyrillic": "кириллица, шрифты или подписи",
          "layout": "композиция, перегрузка или вёрстка",
          "other": "дефектов нет или главный дефект другого типа"
        }
      }
    }
  },
  "dry_run": true,
  "return_top": 5
}
```

Ограничения смешанных частей: комбинации `text + image` с разными `resolution` подтверждены на Google; `image + PDF` в одном `parts` схемой и preflight разрешены, но отдельной живой пробы Step 0 для такой пары нет — для строгого продакшна сначала отдельная проба или два вызова. Тяжёлые медиа (audio/video/PDF) в одном запросе не комбинируйте без пробы: правило — один такой файл на запрос.

### III.3. Экономичная воронка изображений: `low` (256 ток) → `ultra_high` (2209 ток)

Калибровка image-токенов: `low=256`, `medium=529`, `high=1089`, `ultra_high=2209`; для HTTPS-картинки неизвестного размера планировщик берёт запас `×1.25`. `ultra_high` допустим только для image на Google; OpenRouter принимает image только `low`, поэтому такая воронка — Google-only.

Этап 1 — черновой скрин всех карточек на `low`, `scope: "per_item"` (1 файл = 1 элемент):

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "media",
    "paths": [
      "samples/photos/card_001.png",
      "samples/photos/card_002.png",
      "samples/photos/card_003.png"
    ],
    "kind": "image",
    "resolution": "low"
  },
  "scope": "per_item",
  "rubric": {
    "name": "image_triage_low_v1",
    "guide": "Быстрый черновой скрин на low. Задача — не пропустить подозрительный кадр; сомнительные помечай needs_closeup=true.",
    "questions": {
      "likely_defect": {
        "type": "bool",
        "instructions": "Есть ли на фото заметный дефект или несоответствие?",
        "true_description": "Виден дефект товара, упаковки, текста или явное несоответствие.",
        "false_description": "Явных дефектов на обзорном фото не видно."
      },
      "needs_closeup": {
        "type": "bool",
        "instructions": "Нужно ли проверить этот кадр в высоком разрешении?",
        "true_description": "Есть подозрение на мелкий дефект, нечитаемый текст или низкая уверенность.",
        "false_description": "Кадр чистый или дефект уже очевиден на low."
      },
      "defect_area": {
        "type": "choice",
        "instructions": "Где вероятнее всего проблема?",
        "options": {
          "label_text": "этикетка, текст или маркировка",
          "surface": "поверхность или корпус товара",
          "background": "фон, края кадра или упаковка",
          "other": "дефекта нет или область неясна"
        }
      }
    }
  },
  "dry_run": true,
  "return_top": 10
}
```

Отбор кандидатов после живого прогона — бесплатный `decide_query` (`compact` и `questions` работают только с `action: "filter"`):

```json
{
  "run_id": "run_20261217_120000_abcd",
  "action": "filter",
  "compact": true,
  "questions": ["needs_closeup", "likely_defect", "defect_area"],
  "where": {
    "logic": "and",
    "conditions": [
      {
        "question_id": "needs_closeup",
        "field": "prob",
        "op": ">=",
        "value": 0.5
      }
    ]
  },
  "sort_by": {
    "question_id": "needs_closeup",
    "field": "prob",
    "order": "desc"
  },
  "limit": 50
}
```

Этап 2 — только отобранные файлы (`ultra_high`, новый `media`-источник; `from_run` медиа-части не переносит):

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "media",
    "paths": ["samples/photos/card_001.png"],
    "kind": "image",
    "resolution": "ultra_high"
  },
  "scope": "per_item",
  "rubric": {
    "name": "image_micro_defect_v1",
    "guide": "Уточняющий проход на ultra_high. Ищи мелкие дефекты, невидимые на low: микротрещины, искажённые буквы, следы вскрытия.",
    "questions": {
      "has_micro_defect": {
        "type": "bool",
        "instructions": "Виден ли на крупном плане мелкий дефект?",
        "true_description": "Видна микротрещина, искажённая буква, след вскрытия или иной мелкий дефект.",
        "false_description": "Мелких дефектов не видно."
      },
      "defect_severity": {
        "type": "score",
        "instructions": "Насколько серьёзен дефект для приёмки?",
        "levels": [
          "Дефекта нет",
          "Косметический, можно принять",
          "Существенный, нужна компенсация или возврат",
          "Критичный, товар непригоден"
        ]
      },
      "recommended_route": {
        "type": "choice",
        "instructions": "Какое решение принять по карточке?",
        "options": {
          "auto_pass": "принять автоматически",
          "manual_review": "отправить человеку",
          "reject": "отклонить или вернуть",
          "other": "другое решение"
        }
      }
    }
  },
  "dry_run": true
}
```

### III.4. Видеоокна: `start_offset`/`end_offset`/`fps`/`content_layers` и воронка `low fps=1` → `high fps=2`

Один видеофайл — один медиа-элемент и один батч. Настройки окна задаются на видео-части (или в legacy-режиме на `media` при `kind: "video"`): `start_offset`/`end_offset` — строки секунд `"0s"`, `"10.5s"` с `end_offset > start_offset`; `fps` в `(0, 24]`; `content_layers` — `["frames"]`, `["audio"]` или `["frames","audio"]`. Оценка: `low=64` и `high=256` ток/кадр (измерено), `medium=160` — линейная интерполяция между ними; `fps` по умолчанию 1; аудиодорожка видео оценивается сверху ~52 ток/с. `ultra_high` для видео отклоняется preflight (`unsupported_capability`, `resolution:video`). OpenRouter отклоняет `resolution`/`fps`/offsets/`content_layers` для видео.

Этап 1 — дешёвое окно `low`, `fps: 1`, кадры + звук:

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "media",
    "parts": [
      {
        "type": "video",
        "path": "samples/video/lesson.mp4",
        "resolution": "low",
        "fps": 1,
        "content_layers": ["frames", "audio"],
        "start_offset": "0s",
        "end_offset": "10s"
      }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "video_window_screen_v1",
    "guide": "Оценивай только переданное окно видео и его звук. Не делай выводов о материале за пределами окна.",
    "questions": {
      "has_target_event": {
        "type": "bool",
        "instructions": "Есть ли в окне целевое событие: важная схема, финальный блок кода или заметный дефект кадра?",
        "true_description": "В окне виден целевой объект или событие.",
        "false_description": "В окне нет целевого события или оно неразличимо."
      },
      "has_visual_glitches": {
        "type": "bool",
        "instructions": "Есть ли в окне визуальные дефекты: чёрные кадры, дёрганье, перекрытие текста или сильный расфокус?",
        "true_description": "Присутствует хотя бы один заметный визуальный дефект.",
        "false_description": "Заметных визуальных дефектов нет."
      },
      "window_quality": {
        "type": "score",
        "instructions": "Насколько окно пригодно для дальнейшего просмотра или монтажа?",
        "levels": [
          "Брак, использовать нельзя",
          "Много проблем, нужна пересъёмка или перерендер",
          "Есть замечания, но можно использовать после правки",
          "Готово к использованию"
        ]
      },
      "recommended_action": {
        "type": "choice",
        "instructions": "Что делать с этим окном?",
        "options": {
          "keep": "оставить как есть",
          "review": "отправить на ручную проверку",
          "drop": "выбросить или перерендерить",
          "other": "другое действие или недостаточно данных"
        }
      }
    }
  },
  "dry_run": true,
  "return_top": 5
}
```

Этап 2 — уточнение отобранных окон на `high`, `fps: 2`, те же offsets (новый `decide_run`; Files API URI между вызовами не переиспользуется — файл заново загружается и удаляется в `finally`, поэтому каждое окно оплачивается отдельно). Для длинной записи окна лучше заранее нарезать `ffmpeg` в отдельные файлы; таймкодов и `span` модель не возвращает, таймлайн собирается в коде по именам окон.

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "media",
    "parts": [
      {
        "type": "video",
        "path": "samples/video/lesson.mp4",
        "resolution": "high",
        "fps": 2,
        "content_layers": ["frames", "audio"],
        "start_offset": "0s",
        "end_offset": "10s"
      }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "video_window_detail_v1",
    "guide": "Уточняющий проход по короткому окну на высоком fps. Оценивай мелкие детали кадра и синхронность звука только внутри окна.",
    "questions": {
      "micro_defect_present": {
        "type": "bool",
        "instructions": "Виден ли в окне мелкий дефект: поплывший текст, мелкий мусор, лишний объект или артефакт перехода?",
        "true_description": "Мелкий дефект различим на кадрах окна.",
        "false_description": "Мелких дефектов не видно."
      },
      "audio_visual_desync": {
        "type": "bool",
        "instructions": "Есть ли заметное рассинхронизирование звука и картинки?",
        "true_description": "Звук и изображение заметно расходятся по времени или не соответствуют друг другу.",
        "false_description": "Звук и картинка согласованы."
      },
      "defect_severity": {
        "type": "score",
        "instructions": "Насколько серьёзен найденный дефект для конечного результата?",
        "levels": [
          "Дефекта нет",
          "Косметический, не мешает восприятию",
          "Заметный, требует правки перед публикацией",
          "Критичный, материал непригоден"
        ]
      }
    }
  },
  "dry_run": true
}
```

`content_layers: ["frames"]` отключает аудиослой, если нужна только картинка. Для аудиовизуальной синхронности и первых 3–5 секунд креативов используйте `content_layers: ["frames","audio"]` и узкое окно.

### III.5. PDF: `page_text` → `page_image` на Google и plain PDF на OpenRouter

PDF — один файл на запрос. `page_text` не даёт image-токенов (извлечённый текст тарифицируется как текст), `page_image` рендерит страницы: `low=260`, `medium=532`, `high=1080` ток/стр. (Step 0). `ultra_high` для PDF отклоняется preflight (`resolution:pdf`). `page_options.content_layers` приоритетнее legacy `layers`. `page_options.start_page`/`end_page` и `pages` есть в схеме и preflight, но Step 0 отдельно подтвердил именно `content_layers` (`page_text`, `page_image`, оба) и `resolution`: диапазон страниц на прод-данных сначала проверьте отдельной пробой.

Этап 1 — дешёвый текстовый слой:

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "media",
    "parts": [
      {
        "type": "pdf",
        "path": "samples/pdf/contract.pdf",
        "page_options": {
          "content_layers": ["page_text"]
        }
      }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "pdf_text_screen_v1",
    "guide": "Оценивай только извлечённый текст PDF. Если текстового слоя недостаточно для вывода, выбирай other.",
    "questions": {
      "is_contract": {
        "type": "bool",
        "instructions": "Является ли документ договором или соглашением?",
        "true_description": "В тексте есть признаки договора или соглашения.",
        "false_description": "Документ не является договором или тип неясен."
      },
      "mentions_signature": {
        "type": "bool",
        "instructions": "Упоминается ли в тексте подпись или подписант?",
        "true_description": "Есть явное упоминание подписи или подписанта.",
        "false_description": "Упоминаний подписи нет."
      },
      "document_type": {
        "type": "choice",
        "instructions": "К какому типу относится документ?",
        "options": {
          "contract": "договор или соглашение",
          "invoice": "счёт или инвойс",
          "receipt": "чек или квитанция",
          "other": "другой тип или недостаточно текста"
        }
      }
    }
  },
  "dry_run": true
}
```

Этап 2 — визуальная проверка страниц только для отобранных документов/страниц (`resolution: "high"`, `page_image`):

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "media",
    "parts": [
      {
        "type": "pdf",
        "path": "samples/pdf/contract.pdf",
        "resolution": "high",
        "page_options": {
          "content_layers": ["page_image"]
        }
      }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "pdf_page_image_check_v1",
    "guide": "Оценивай отрендеренные страницы: подпись, печать, читаемость реквизитов. Текстовый слой здесь отключён.",
    "questions": {
      "signature_visible": {
        "type": "bool",
        "instructions": "Видна ли на странице собственноручная подпись или штамп?",
        "true_description": "На изображении страницы видна подпись или штамп.",
        "false_description": "Подписи или штампа на странице не видно."
      },
      "legible": {
        "type": "score",
        "instructions": "Насколько читаемы реквизиты и основной текст на изображении страницы?",
        "levels": [
          "Текст нечитаем",
          "Читается только крупный текст",
          "Основной текст читаем, мелкие детали размыты",
          "Все реквизиты читаемы"
        ]
      }
    }
  },
  "dry_run": true
}
```

OpenRouter PDF: подтверждённый путь — plain `type: "pdf"` с `path` (адаптер отправляет его в `state` блоком `type: "file"` с data-URI). `page_options`, `resolution`, `pages`, `layers`, `content_layers` на OpenRouter отклоняются preflight (`pdf_page_options`, `resolution:pdf`). Помните: на OpenRouter `from_run` также не переносит медиа.

```json
{
  "provider": "openrouter",
  "model": "gemini2",
  "source": {
    "type": "media",
    "parts": [
      {
        "type": "pdf",
        "path": "samples/pdf/contract.pdf"
      }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "pdf_basic_openrouter_v1",
    "guide": "Оценивай документ целиком: текст и вёрстку. Выбор слоёв страниц и resolution здесь недоступны.",
    "questions": {
      "has_signature": {
        "type": "bool",
        "instructions": "Есть ли в документе подпись или штамп?",
        "true_description": "В документе видна подпись или штамп.",
        "false_description": "Подписи и штампа нет."
      },
      "document_type": {
        "type": "choice",
        "instructions": "К какому типу относится документ?",
        "options": {
          "contract": "договор или соглашение",
          "invoice": "счёт или инвойс",
          "receipt": "чек или квитанция",
          "other": "другой тип"
        }
      },
      "readability": {
        "type": "score",
        "instructions": "Насколько документ читаем для автоматической проверки?",
        "levels": [
          "Текст нечитаем",
          "Читается только часть",
          "Документ в целом читаем",
          "Полностью читаем"
        ]
      }
    }
  },
  "dry_run": true
}
```

### III.6. Внешние URL: HTTPS-картинка и YouTube — только Google

SSRF-валидация URL-медиа выполняется до адаптера и сети: только `https://`, без логина/пароля в URL, запрещены `localhost`/`.local`, private/loopback/link-local/CGNAT IPv4/IPv6 и домены, резолвящиеся в эти диапазоны; ошибка DNS — fail-closed `invalid_url`. Для не-YouTube URL `dry_run` тоже делает DNS-проверку (в офлайн-тестах lookup инжектируется). Google принимает HTTPS-ссылки только для `image` и отдельно YouTube — для `video`; обычные HTTPS audio/pdf/video и любые URL на OpenRouter отклоняются preflight (`remote_url:*`, `youtube_url`).

YouTube-видео (Google; окно 0–5 с, `low`, `fps: 1`):

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "media",
    "parts": [
      {
        "type": "video",
        "url": "https://www.youtube.com/watch?v=jNQXAC9IVRw",
        "resolution": "low",
        "fps": 1,
        "content_layers": ["frames", "audio"],
        "start_offset": "0s",
        "end_offset": "5s"
      }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "youtube_window_qa_v1",
    "guide": "Оценивай только переданное окно YouTube-ролика: визуальный ряд и звук.",
    "questions": {
      "has_visual_content": {
        "type": "bool",
        "instructions": "Есть ли в окне содержательный видеоряд, а не чёрный экран или статичная заставка?",
        "true_description": "В окне виден содержательный видеоряд.",
        "false_description": "Видеоряд отсутствует, чёрный экран или статичная заставка."
      },
      "has_speech": {
        "type": "bool",
        "instructions": "Слышна ли в окне человеческая речь?",
        "true_description": "В аудио окна присутствует разборчивая речь.",
        "false_description": "Речи нет или слышен только шум или музыка."
      },
      "content_rating_guess": {
        "type": "choice",
        "instructions": "Какой контентный уровень вероятнее всего соответствует окну?",
        "options": {
          "safe_general": "безопасный общий контент",
          "teen": "подростковый контент",
          "adult_or_sensitive": "взрослый или чувствительный контент",
          "other": "недостаточно данных"
        }
      }
    }
  },
  "dry_run": true
}
```

HTTPS-картинка (Google; URL-картинка оценивается с запасом `×1.25` к токенам resolution):

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "media",
    "parts": [
      {
        "type": "image",
        "url": "https://storage.googleapis.com/generativeai-downloads/images/scones.jpg",
        "resolution": "low"
      }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "url_image_screen_v1",
    "guide": "Оценивай только изображение, полученное по HTTPS-ссылке.",
    "questions": {
      "contains_food": {
        "type": "bool",
        "instructions": "Изображены ли на картинке продукты питания?",
        "true_description": "На картинке видна еда или продукты.",
        "false_description": "Еды на картинке нет."
      },
      "has_visible_text": {
        "type": "bool",
        "instructions": "Есть ли на картинке читаемый текст или подписи?",
        "true_description": "На картинке присутствует заметный текст.",
        "false_description": "Текста на картинке нет."
      }
    }
  },
  "dry_run": true
}
```

### III.7. Аудио: `audio/l16`, звонки и скрин до STT

Google принимает сырое аудио без STT; подтверждённые MIME — `wav`, `mp3`, `aac`, `ogg`, `flac`, `opus`, `aiff` и telephony `audio/l16` с `sample_rate`/`channels` (по умолчанию 16000/1; для `.l16`/`.pcm` MIME определяется по расширению). `audio/alaw`, `audio/mulaw`, `audio/webm` в подтверждённую матрицу не входят и отклоняются; OpenRouter принимает только wav (`audio/wav`, `audio/x-wav`, `audio/wave`) и не поддерживает telephony. Один audio-файл = один медиа-элемент и один батч; таймкодов/`span` нет — звонок длиннее 1–3 минут режьте `ffmpeg`/VAD на перекрывающиеся чанки (например, 60–120 с с перекрытием 10–15 с) и собирайте таймлайн в коде по именам чанков. Standalone-аудио оценивается ~31 ток/с (калибровка 30.3).

Пример: mixed text + audio, проверка скрипта звонка (идея из PDF — комплаенс-аудит звонков и отсев до STT):

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "media",
    "parts": [
      {
        "type": "text",
        "text": "Скрипт разговора: оператор обязан представиться, предупредить о записи и не перебивать клиента."
      },
      {
        "type": "audio",
        "path": "samples/audio/call_chunk_001.l16",
        "sample_rate": 16000,
        "channels": 1
      }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "audio_call_qa_v1",
    "guide": "Оценивай короткий фрагмент звонка: смысл, темп и интонацию без транскрибации. Таймкодов внутри фрагмента не возвращай — только вердикты.",
    "questions": {
      "contains_speech": {
        "type": "bool",
        "instructions": "Содержит ли фрагмент разборчивую речь?",
        "true_description": "В аудио слышна человеческая речь.",
        "false_description": "Речи нет: тишина, шум или музыка."
      },
      "compliance_breach": {
        "type": "bool",
        "instructions": "Нарушен ли хотя бы один обязательный пункт скрипта?",
        "true_description": "Оператор не представился, не предупредил о записи или перебивал клиента.",
        "false_description": "Обязательные пункты скрипта соблюдены или неприменимы."
      },
      "call_intent": {
        "type": "choice",
        "instructions": "Какая основная тема обращения?",
        "options": {
          "billing": "оплата, счёт или списание",
          "support": "техническая проблема или консультация",
          "complaint": "жалоба или конфликт",
          "other": "другая тема или недостаточно данных"
        }
      },
      "customer_irritation": {
        "type": "score",
        "instructions": "Насколько раздражён клиент по интонации и словам?",
        "levels": [
          "Спокойный нейтральный тон",
          "Лёгкое недовольство",
          "Заметное раздражение",
          "Сильное раздражение или угроза эскалации",
          "Явная агрессия или крик",
          "Невозможно оценить"
        ]
      }
    }
  },
  "dry_run": true
}
```

Короткий скрин 3–5 с с `choice` (`human`/`voicemail`/`silence_or_noise`/`robot`/`other`) перед STT — тот же источник с одним audio-файлом; экономия достигается оркестрацией до запуска распознавания. Live-стриминг, WebSocket и real-time control plane не поддерживаются: только батчевые файлы/срезы.

### III.8. Код, логи и домашние задания: `per_item`, пресеты и скриншоты

Для текстовых аудитов используйте `source.type: "files"` с явным списком (он не подчиняется `BASE_IGNORE`, включая `build/`, но каждый путь проверяется на `DECIDE_ALLOWED_ROOT`; отсутствующие/бинарные файлы дают `warnings` и `items_skipped`). `scope: "per_item"` — 1 файл = 1 элемент: движок может упаковать несколько текстовых элементов в общий батч `N × M`, но каждый файл остаётся отдельным `item_id`; медиа-элементы всегда изолируются по одному батчу. Не смешивайте разнородные файлы (UI-диалоги, SQL-миграции, тесты, логи) под одну узкую рубрику — делите на однородные срезы; связку «план + код подсистемы» проверяйте через `scope: "whole"`, если всё влезает в 262K (безопасный бюджет ~80%).

Пресет рубрики указывается по имени файла внутри `rubrics/` (`code_review_and_logs.json`, `logs_triage.json`). Пример аудита кодового среза:

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "files",
    "paths": [
      "src/core/registry.ts",
      "src/core/preflight.ts",
      "src/core/schema.ts"
    ]
  },
  "scope": "per_item",
  "rubric": "code_review_and_logs.json",
  "dry_run": true,
  "return_top": 10,
  "sort_by": {
    "question_id": "log_quality",
    "field": "score",
    "order": "asc"
  }
}
```

Отдельный однородный прогон по логу (пример пути замените своим; логи — текстовый источник, не медиа):

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "file",
    "path": "logs/app.log",
    "mode": "lines",
    "max_lines": 500
  },
  "scope": "per_item",
  "rubric": "logs_triage.json",
  "dry_run": true,
  "return_top": 15
}
```

Проверка домашней работы по скриншотам (идея из PDF: код/терминал/скриншоты SQL Debug Toolbar): один `decide_run` на работу, `media.parts` — текст задания и кода + скриншоты с разным `resolution` (обзор `low`, терминал `high`). `pytest`/`ruff` и статические проверки запускаются вашим скриптом до API и добавляются текстом; модель не возвращает номера строк, текст отзыва или координаты:

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "media",
    "parts": [
      {
        "type": "text",
        "text": "Задание: реализовать Django-представление и объяснить результат в SQL Debug Toolbar. Критерии: миграции, ORM-запросы, обработка ошибок, читаемость."
      },
      {
        "type": "image",
        "path": "samples/homework/overview.png",
        "resolution": "low"
      },
      {
        "type": "image",
        "path": "samples/homework/terminal.png",
        "resolution": "high"
      }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "homework_screenshot_review_v1",
    "guide": "Оценивай работу по тексту задания и скриншотам. Не запускай код и не придумывай строки, которых нет на скриншотах.",
    "questions": {
      "submission_kind": {
        "type": "choice",
        "instructions": "Какой тип сдачи перед тобой?",
        "options": {
          "code_screenshots": "скриншоты кода и терминала",
          "sql_debug_screenshots": "скриншоты SQL/Debug Toolbar",
          "text_only": "только текст задания или кода",
          "other": "другой тип или недостаточно данных"
        }
      },
      "has_required_parts": {
        "type": "bool",
        "instructions": "Содержит ли работа все ключевые части задания: реализацию, запуск и объяснение результата?",
        "true_description": "На скриншотах и в тексте видны реализация, запуск и объяснение результата.",
        "false_description": "Одной из ключевых частей нет или она неразличима."
      },
      "obvious_bug": {
        "type": "bool",
        "instructions": "Виден ли на скриншотах явный баг: ошибка запуска, пустой результат запроса или очевидно неверная логика?",
        "true_description": "На скриншоте или в коде виден явный баг или непройденный запуск.",
        "false_description": "Явных багов на скриншотах не видно."
      },
      "work_quality": {
        "type": "score",
        "instructions": "Насколько работа соответствует критериям задания?",
        "levels": [
          "Не соответствует критериям",
          "Реализована малая часть критериев",
          "Большинство критериев выполнено с замечаниями",
          "Работа полностью соответствует критериям"
        ]
      }
    }
  },
  "dry_run": true
}
```

### III.9. Что отфильтровано или адаптировано из PDF

* **Адаптировано под `decide-core`:** реальный таймлайн/EDL/сборка дублей и нарезка окон — внешним `ffmpeg`/кодом (модель не возвращает `span` и не пишет EDL/XML); таймкоды берутся из имён чанков; точные числа матов/координаты/отзывы — внешним aligner/LLM/кодом; многоэтапные циклы PASS/RETRY/AUTO-PASS/Shadow Mode и калибровка порогов — детерминированным кодом поверх вероятностей и `confidence`; настройка `prompt`/рубрик — внешней LLM, `decide-core` даёт фиксированный JSON-вердикт.
* **Живые комбинации Step 0:** подтверждены `text + image(low) + image(ultra_high)` на Google, отдельно PDF/видео/аудио и mixed text+PDF на OpenRouter. `image + PDF` в одном `parts`, `start_page/end_page` и mixed audio+video без отдельной пробы не обещайте в строгом продакшне. OpenRouter mixed с несколькими медиа-частями и URL/YouTube/telephony — NOT RUN (консервативно `false`).
* **Отфильтровано (нет в контракте/Step 0):** real-time streaming/WebSocket и live control plane; `box`/bbox/координаты (`unsupported_in_mvp`); OCR-вывод, генерация текста, tool calling, thinking; точные таймкоды/`span`; EDL/XML/субтитры; контекстное кэширование и Batch API; переиспользование Files API URI между вызовами (каждый батч загружает и удаляет файл); отдельная модальность CSV/офисных документов (конвертируйте в `text`/`files` или PDF); `audio/alaw`, `audio/mulaw`, `audio/webm` и OpenRouter-аудио кроме wav; любые URL на OpenRouter и HTTPS не-image/не-YouTube на Google; `ultra_high` для video/PDF; Polza `google/gemini-decision-2` (`modalities=[]`).
* **Батчинг и стоимость:** один audio/video/PDF-файл на запрос (в `per_item` — 1 файл = 1 батч); пачка кадров изображений допустима в `scope: "whole"`. `from_run` переносит только текстовые/JSONL-эпизоды, не медиа. Ответы `gemini2` не зажимают `prob` в `[0.01, 0.99]`; `score.confidence` spread-aware и хранится отдельно от `probabilities`. До 1000 вопросов на Google — по docs (живой потолок не измерялся); `choice` рекомендуется `<= 50` опций с ключом `other`, `score` — `2..10` ступеней (у `gemini2` жёсткий потолок 255, выше 10 — предупреждение).
