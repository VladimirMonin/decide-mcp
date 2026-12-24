---
name: decide-core
description: "Use when working with decide-core / decide-mcp — decide_run, decide_query, decide_models, rubrics, decision models (gemini2/gemini/jev/luna/ms), multimodal image/audio/video/PDF analysis (Google gemini-decision-2 default; OpenRouter/Polza limits), large code/log/test audits, Pi v3 session JSONL retrospectives, communication humanizing QA, correspondence triage, 2-layer visual UI QA funnel, or content/docs QA. Trigger on decide_run/decide_query/decide_models, decision screening, multimodal media, funnel from_run, Pi v3 JSONL, source files, visual UI QA, communication QA, or provider switching between google, polza, and openrouter."
metadata:
  version: "1.2.0"
  updated: "2026-12-24"
---

# decide-core / decide-mcp

`decide-core` — локальный MCP-инструмент и движок для массового анализа кода, логов, тестов, текстов/переписки, агентских сессий и медиа (текст, изображения, аудио, видео, PDF) на decision-моделях. Основной агент передаёт источник и рубрику, а ядро само читает диск, режет батчи, сохраняет вероятности в SQLite и возвращает компактную сводку/топ. Не пересказывай и не заменяй контракт: точные схемы и параметры — в `docs/architecture/contracts.md`, шлюзы и лимиты — в `docs/architecture/providers-and-models.md`, правила рубрик — в `docs/guides/ru/rubrics-and-funnels.md`, очеловечивание и контроль переписки — в `docs/guides/ru/communication-quality-and-humanizing.md`, рецепты — в `docs/guides/ru/cookbook-use-cases.md` (пути от корня репозитория `decide-core`; в одиночной установке skill опирайся на самодостаточные разделы и `references/` ниже).

## Рабочий цикл

1. Перед дорогими/мультимодальными прогонами: `decide_models` (дефолт, провайдеры, `capability_matrix`, пресеты) и `decide_run` с `dry_run: true` — он показывает план, `plan.estimated_tokens` и `warnings` без сети и записи в БД (`run_id: null`, `stats.provider_meta: null`). CLI `node dist/cli/decide.js ...` только показывает дефолт/провайдеров/матрицу и оценку не запускает.
2. `decide_run` сохраняет прогон и отдаёт `run_id`, статистику, `warnings`, `summary` и `top_items`.
3. `decide_query` бесплатно уточняет срез: `filter` (при необходимости `compact: true`), `aggregate`, `inspect`, `compare`.
4. Топ проверяй по первичке (код, лог, тест, дифф, оригинал сессии, исходный файл); decision-модель не является финальным судьёй.
5. Живые платные вызовы помечай `[PAID]` в команде, выводе и отчёте. Ключи и личные пути не выводи. Живой Google-прогон считает `cost_usd` по `$0.10 / 1M` входных, `$0` выходных.

## Дефолт, переключение provider/model и ошибки

- Встроенный дефолт — **`google / gemini2` (`gemini-decision-2`)**: `text,image,audio,video,pdf`, окно 262K, до 1000 вопросов на Google по docs. Иерархия: явные `provider`/`model` → ENV `DECIDE_PROVIDER`/`DECIDE_MODEL` (legacy `DECIDE_DEFAULT_MODEL` ниже) → `.env` → встроенный дефолт; пустые/пробельные ENV и неиспользуемые ключи в `.env` считаются незаданными. `model` принимает алиас (`gemini2`) или provider model ID (`gemini-decision-2`, `google/gemini-decision-2`).
- MCP-сервер держит ленивый пул адаптеров по ключам: явный `provider: "google" | "polza" | "openrouter"` выбирает шлюз по своему env-ключу (`GEMINI_API_KEY`, `POLZA_API_KEY`, `OPENROUTER_API_KEY`). Нет ключа — `provider_not_configured` с именем переменной (без значения).
- `provider_mismatch` — только реальная неподдержка модели выбранным/дефолтным шлюзом; молчаливой смены шлюза нет, бери `provider` из подсказки.
- `unsupported_capability` возвращается preflight до `dry_run` и сети, если пара `(provider, model)` не поддерживает модальность/resolution/фичу; поля: `feature`, `provider`, `model`, `model_alias`, `supported_providers`. Адаптерный fallback вне preflight — `unsupported_media_for_provider`.
- **Polza:** у `google/gemini-decision-2` `modalities=[]`, все features `false` (модели нет). Не используй Polza для `gemini2`/медиа; остальные модели Polza текстовые (`supports_media=false`).
- **OpenRouter:** `provider:"openrouter"`, `model:"gemini2"`, но строго: image только `resolution:"low"` (`detail:"low"`), audio только `wav/x-wav/wave`, PDF — plain `type:"pdf"` без `page_options`/`resolution`/`pages` (адаптер шлёт блок `type:"file"` с data-URI), видео без `resolution`/`fps`/offsets/`content_layers`, URL/YouTube/telephony `false`, `mixed_resolution_per_part=false`. Неподтверждённые поля/модальности отклоняются preflight `unsupported_capability`.
- **Google-only возможности:** image `low|medium|high|ultra_high`; video `low|medium|high` + `fps`/offsets/`content_layers`; PDF `low|medium|high` + `page_options`; HTTPS-картинка и YouTube-видео по URL; telephony `audio/l16` с `sample_rate`/`channels`. `ultra_high` для video/PDF — `unsupported_capability` (`resolution:video`/`resolution:pdf`) до сети. HTTPS только `https://`, без логина, localhost/private диапазонов; SSRF fail-closed `invalid_url` (не-YouTube URL в `dry_run` тоже делает DNS-lookup).
- Пресеты рубрик указываются **именем файла внутри `rubrics/`** (`"code_review_and_logs.json"`, `"logs_triage.json"`, `"agent_funnel_stage1.json"`, `"communication_humanize_qa.json"`, `"correspondence_triage_and_tone.json"`). `decide_models.presets` возвращает строки с префиксом `rubrics/...`, но `loadRubric` ищет файл внутри `rubrics/`, поэтому префикс в аргументе ломает загрузку (`invalid_rubric`).

## Источники без костылей

- **Pi v3 JSONL.** `source: { "type": "jsonl", "path": "sessions/a.jsonl" }` автоопределяет Pi v3 по структуре строк (`jsonl_format: "auto" | "generic" | "pi_session_v3"`). Служебные строки (`session`, `model_change`, `thinking_level_change`, `context_edit`, `compaction` и т.п.) пропускаются. Блоки `message.content[]` дают `step_id`, `role`, `tool_name`, `text`, `thinking`, `tool_args`, `tool_result`, `is_error`; `toolResult` сопоставляется с `toolCall`. Base64/`data:image/...` заменяются `[image omitted]` и не пишутся в SQLite. Для воронки: `projection: "skeleton"` + `prefilter_tags: true` на скрининге, `projection: "full"` через `from_run` на разборе. Не пиши внешние Python-нормализаторы.
- **Явные файлы.** `source: { "type": "files", "paths": ["src/a.ts", "build/build.py", "logs/a.log"] }` читает именно перечисленные текстовые файлы (включая `build/`), не применяя `BASE_IGNORE`, дедуплицирует и проверяет `DECIDE_ALLOWED_ROOT`. Бинарники/отсутствующие пути дают `warnings` и `items_skipped`.
- **Glob.** `glob` исключает `.git`, `node_modules`, `dist`, `build`, `.venv`, `*.lock` и бинарники; скрытое `BASE_IGNORE` отражается в `warnings`. Для `build/` используй явный `files` или `include_default_ignored: true`.
- **Текстовый `per_item`:** 1 файл = 1 элемент; движок может упаковать несколько текстовых элементов в батч `N × M`, но у каждого файла свой `item_id`. Не смешивай разнородные файлы под узкую рубрику; связку «план + код» проверяй через `scope: "whole"`. Файлы >100 КБ дают сглаженный скор — сигнал/приоритет или чанкуй.
- **`from_run`** переносит только текстовые/JSONL-эпизоды (цель помечена `=== TARGET ITEM [<id>] (EVALUATE THIS ITEM) ===`, соседи — `CONTEXT BEFORE/AFTER`); медиа-части не переносятся — для медиа-воронки делай новый `media`-источник с отобранными путями/окнами.

## Мультимодальный источник `media`

- Ровно одно из `path`, `paths`, `url`, `urls`, `parts`. `parts` — canonical mixed-вход: один упорядоченный элемент, порядок `text → media → text → media` сохраняется как во входе. При `parts` верхнеуровневые `kind/resolution/fps/layers/content_layers/pages/page_options/start_offset/end_offset/sample_rate/channels` запрещены — всё на частях; alias `{type:"media",kind:"image"}` допустим. Legacy `paths`/`urls` в `scope:"whole"` склеивают текст→медиа только для плоского списка без `parts`; если важен порядок — только `parts`.
- Per-part настройки: image/video/pdf `resolution`; video `fps` в `(0,24]`, `content_layers` (`frames`/`audio`), offsets строками `"0s"`/`"10.5s"` (`end_offset > start_offset`); pdf `page_options.content_layers` (`page_text`/`page_image`, приоритетнее legacy `layers`), `pages`/`start_page`/`end_page`; audio `sample_rate`/`channels` (для `.l16`/`.pcm` MIME `audio/l16`, по умолчанию 16000/1). Пути проверяются через общий `paths.ts` (`resolveInsideRoot` + `realpath`, поддерживаются симлинк-корни macOS `/tmp`/`/var` и смешанные абсолютные пути); на macOS `ffprobe` дополнительно ищется в `/opt/homebrew/bin` и `/usr/local/bin`; MIME определяется по magic/расширению и должен совпадать с `kind`.
- **Батчинг:** один audio/video/PDF-файл на запрос (в `per_item` — 1 файл = 1 батч; mixed `parts`-элемент в `per_item` тоже изолируется). Пачка кадров изображений допустима в `scope:"whole"`; в `per_item` изображения идут отдельными элементами. Google видео/крупные файлы загружает через Files API на батч и удаляет в `finally`; URI между вызовами не переиспользуется, контекстного кэша нет — каждое окно/вызов оплачивается.
- **Подтверждённые MIME/комбинации:** Google audio — wav/mp3/aac/ogg/flac/opus/aiff/`audio/l16`; OpenRouter audio — только wav. `alaw`/`mulaw`/`audio/webm` не подтверждены. Google mixed `text + image(low) + image(ultra_high)` подтверждён; OpenRouter mixed `text + PDF` подтверждён. `image + PDF` в одном `parts`, mixed audio+video и `start_page/end_page` схемой/preflight разрешены, но отдельной живой пробы Step 0 нет — для строгого продакшна отдельная проба или два вызова.
- **Не поддерживается:** real-time streaming/WebSocket, `span`/таймкоды, `box`/bbox/OCR-вывод, генерация текста/EDL/субтитры/tool calling; `box` — `unsupported_in_mvp`. CSV/офисные документы не отдельная модальность — конвертируй в `text`/`files` или PDF. `from_run` не переносит медиа.

## Экономичные воронки и калибровка токенов

- **Image `low` → `ultra_high`:** `low=256`, `medium=529`, `high=1089`, `ultra_high=2209` токенов; URL-картинка `×1.25` запас. Черновой скрин всех кадров на `low`, отбор через `decide_query filter compact`, затем `ultra_high` только для кандидатов (Google-only).
- **PDF `page_text` → `page_image`:** `page_text` — 0 image-токенов (текст тарифицируется как текст); `page_image` — `low=260`, `medium=532`, `high=1080` ток/стр.; `ultra_high` PDF запрещён preflight. Второй этап — новый `media`-прогон по отобранным документам.
- **Видео `low fps=1` → `high fps=2`:** `low=64` и `high=256` ток/кадр (измерено), `medium=160` — линейная интерполяция между ними; `fps` по умолчанию 1; аудио-слой видео сверху ~52 ток/с. Сначала `low`, `fps:1`, `content_layers:["frames","audio"]`, короткие окна; затем `high`, `fps:2` только для отобранных окон/файлов. `ultra_high` видео запрещён. Для длинных записей окна режь `ffmpeg` заранее.
- **Аудио:** standalone ~31 ток/с (калибровка 30.3); один файл на запрос; длинный звонок режь `ffmpeg`/VAD на чанки 60–120 с с перекрытием 10–15 с.
- **`per_item` для кода/логов:** 1 файл = 1 элемент; однородные срезы; пресеты `code_review_and_logs.json` / `logs_triage.json` (имя файла внутри `rubrics/`).
- Перед живым прогоном смотри `dry_run.plan.estimated_tokens`. Лимиты рубрики: `choice` 2–255 (рек. ≤ 50, заглушка `other`), `score` 2–10 рек. (у `gemini2` жёстко до 255, >10 — предупреждение; у `jev`/`ms`/`luna` >10 — ошибка). До 1000 вопросов на Google — по docs.

## Компактный `decide_query`

- Для `action: "filter"` используй `compact: true` (и при необходимости `questions: ["q1", "q2"]`): ответ содержит `total`, `returned` и `items` вида `{ item_id, status, values }`, где `values` — плоские `prob` для `bool`, `score` для `score`, `choice` для `choice` (у не-ok — `null`). `compact`/`questions` относятся только к `filter`, для остальных `action` — `invalid_request`.
- `aggregate` — распределения; `inspect` — до 20 `item_ids` с `context_window` 0..10 (для медиа возвращает метаданные частей без base64); `compare` — расхождения двух прогонов. Не читай `runs.sqlite` напрямую.

## Короткие рабочие примеры (MCP JSON и CLI)

Паспорт моделей/провайдеров/матрицы (бесплатно):

```json
{
  "refresh_catalog": false
}
```

CLI обзора конфигурации (платных вызовов нет; оценку запускает только MCP `decide_run`):

```bash
node dist/cli/decide.js --json
node dist/cli/decide.js --matrix --json
node dist/cli/decide.js --provider=openrouter --model=gemini2 --matrix --json
```

Mixed `media.parts`: порядок чередования сохраняется; разный `resolution` на частях — Google-only:

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "media",
    "parts": [
      { "type": "text", "text": "JSON-промпт инфографики: заголовок, два персонажа, правая рука поднята." },
      { "type": "image", "path": "samples/infographic/overview.png", "resolution": "low" },
      { "type": "text", "text": "Крупный план кириллического заголовка и рук:" },
      { "type": "image", "path": "samples/infographic/closeup.png", "resolution": "ultra_high" }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "infographic_visual_qa_v1",
    "guide": "Оценивай комплекс целиком по порядку частей; не выдумывай объекты.",
    "questions": {
      "has_anatomy_glitches": {
        "type": "bool",
        "instructions": "Есть ли лишние конечности, сросшиеся пальцы или анатомические артефакты?",
        "true_description": "Видна лишняя конечность, 6–7 пальцев или искажённое тело.",
        "false_description": "Анатомия естественна, лишних конечностей нет."
      },
      "has_cyrillic_glitches": {
        "type": "bool",
        "instructions": "Есть ли искажённые или нечитаемые кириллические символы?",
        "true_description": "Буквы поплыли, заменены бессмысленными глифами или не читаются.",
        "false_description": "Кириллический текст читаемый и без искажений."
      }
    }
  },
  "dry_run": true
}
```

PDF на Google: сначала дешёвый `page_text`, затем `page_image` + `resolution:"high"` только для отобранных документов/страниц:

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
        "page_options": { "content_layers": ["page_text"] }
      }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "pdf_text_screen_v1",
    "guide": "Оценивай только извлечённый текст PDF; при недостатке текста выбирай other.",
    "questions": {
      "is_contract": {
        "type": "bool",
        "instructions": "Является ли документ договором или соглашением?",
        "true_description": "В тексте есть признаки договора или соглашения.",
        "false_description": "Документ не является договором или тип неясен."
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

PDF на OpenRouter (plain `type:"pdf"`, без `page_options`/`resolution`/`pages`; адаптер шлёт `type:"file"` data-URI):

```json
{
  "provider": "openrouter",
  "model": "gemini2",
  "source": {
    "type": "media",
    "parts": [
      { "type": "pdf", "path": "samples/pdf/contract.pdf" }
    ]
  },
  "scope": "whole",
  "rubric": {
    "name": "pdf_basic_openrouter_v1",
    "guide": "Оценивай документ целиком; выбор слоёв и resolution недоступны.",
    "questions": {
      "has_signature": {
        "type": "bool",
        "instructions": "Есть ли в документе подпись или штамп?",
        "true_description": "В документе видна подпись или штамп.",
        "false_description": "Подписи и штампа нет."
      }
    }
  },
  "dry_run": true
}
```

Видеоокно (Google; этап 2 — тот же блок с `resolution:"high"` и `fps:2`):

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
    "guide": "Оценивай только переданное окно и его звук.",
    "questions": {
      "has_target_event": {
        "type": "bool",
        "instructions": "Есть ли в окне важная схема, финальный код или заметный дефект кадра?",
        "true_description": "В окне виден целевой объект или событие.",
        "false_description": "В окне нет целевого события или оно неразличимо."
      },
      "has_visual_glitches": {
        "type": "bool",
        "instructions": "Есть ли чёрные кадры, дёрганье, перекрытие текста или сильный расфокус?",
        "true_description": "Присутствует хотя бы один заметный визуальный дефект.",
        "false_description": "Заметных визуальных дефектов нет."
      }
    }
  },
  "dry_run": true
}
```

YouTube-видео URL и HTTPS-картинка URL — только Google: `source: {"type":"media","parts":[{"type":"video","url":"https://www.youtube.com/watch?v=...","resolution":"low","fps":1,"start_offset":"0s","end_offset":"5s"}]}` и `source: {"type":"media","parts":[{"type":"image","url":"https://example.com/photo.jpg","resolution":"low"}]}`. Другие HTTPS audio/pdf/video URL и любые URL на OpenRouter отклоняются preflight (`remote_url:*`, `youtube_url`).

Аудит кода через `per_item` и пресет по имени файла:

```json
{
  "provider": "google",
  "model": "gemini2",
  "source": {
    "type": "files",
    "paths": ["src/core/registry.ts", "src/core/preflight.ts"]
  },
  "scope": "per_item",
  "rubric": "code_review_and_logs.json",
  "dry_run": true,
  "return_top": 10
}
```

Компактный срез после прогона:

```json
{
  "run_id": "run_20261217_120000_abcd",
  "action": "filter",
  "compact": true,
  "questions": ["needs_closeup", "likely_defect"],
  "where": {
    "logic": "and",
    "conditions": [
      { "question_id": "needs_closeup", "field": "prob", "op": ">=", "value": 0.5 }
    ]
  },
  "limit": 50
}
```

## Воронка `from_run`

- Stage 1: скелет + 1 `score` (`agent_funnel_stage1.json`), порог отбирается через `decide_query` `filter` (можно `compact`).
- Stage 2: `from_run` с `context_window: 2`, `projection: "full"`, `agent_funnel_stage2.json`. В эпизоде цель выделена `=== TARGET ITEM [<id>] (EVALUATE THIS ITEM) ===`, соседи — `--- CONTEXT BEFORE/AFTER [<id>] ---`; оценивай только целевой шаг, ошибка соседа не переносится на цель.
- Stage 3: классификация первопричин (`agent_funnel_stage3.json`), затем `aggregate` + `inspect` 3–5 примеров и точечные правки силами основного агента.
- Для медиа-воронок `from_run` не подходит: этап 2 — новый `media`-источник с отобранными путями/окнами (например, image `low` → `ultra_high`, PDF `page_text` → `page_image`, video `low fps=1` → `high fps=2`).

## Очеловечивание переписки и контроль качества ответов

Универсальный двухслойный паттерн для исходящих текстов (код-ревью, деловые письма, ответы в техподдержке, обратная связь по задачам) и триажа входящих обращений. Подробный гайд с 4 примерами «до/после» и чеклистом калибровки — в `docs/guides/ru/communication-quality-and-humanizing.md`.

- **Два слоя для исходящих:** Слой 1 (`$0`, локальный линтер: типографика, стоп-слова, лимит длины и **batch anti-clone** на повторы зачинов, концовок и 4-грамм между соседними адресатами, которые `per_item` модель не видит) → Слой 2 (`decide_run` с пресетом `communication_humanize_qa.json`).
- **Ловушка «ложной конкретики»:** наивная рубрика считает плотный пересказ всех 8 пунктов ТЗ хорошей конкретикой. Разделяй `specific_and_grounded` (1–2 яркие детали) и ортогональные штрафы `sounds_like_ai_or_checklist` + `bureaucracy_or_overreaction` (канцелярит, корпоративное «мы», непропорциональная эскалация мелочей); порог переписывания — `>= 0.25`.
- **Триаж входящих:** прогоняй входящие обращения через пресет `correspondence_triage_and_tone.json` (`emotional_heat`, `needs_human_only`, `has_adversarial_or_bot_probe`, `missing_diagnostics`, `message_intent`) до генерации любого черновика или автоответа.
- **Информационные флаги != блокеры:** в прескринах отделяй случайные технические мелочи от критических дефектов сути, чтобы не провоцировать ложное снижение вердикта и жёсткий тон.

## 2-Layer Visual UI QA Funnel (`decide-core` как радар)

Универсальный протокол для скриншотов интерфейсов (PySide6, `pywebview`, Tauri, Electron, Web): дешёвый скрининг всего окна (`medium`) + прицельные макрокропы `1:1` (`ultra_high`) по сеткам выравнивания и оптическим горячим точкам. Полный протокол, JSON-шаблон `parts`, дизайн рубрики и чеклист — в `references/visual-ui-qa-funnel.md`.

- **Staging только внутри разрешённого корня:** перед `decide_run` скопировать скриншоты и кропы в уникальную папку `<DECIDE_ALLOWED_ROOT>/.tmp/<run_id>/`; всегда удалять её в `finally:` с проверкой существования. `path_outside_root` на внешних путях — штатная защита песочницы, а не повод пропускать `decide-core`.
- **Калибровка до доверия `PASS`:** рубрику и боксы кропов сначала проверить на заведомо сломанных образцах (100% FAIL) и на чистых эталонах (0 ложных FAIL); не использовать установку «активно старайся завалить» и не запрещать легитимные доменные термины.
- **Граница роли:** `decide-core` — быстрый дешёвый радар, а не самостоятельный визуальный судья; каждый отмеченный экран проверяется по коду и глазами (`Flash Worker -> Frontier Auditor`).

## 3-уровневая воронка QA документации, статей и инфографики

Для массовой приёмки серий статей, технической документации, гайдов и иллюстраций (`google/gemini2`, ориентир `~$0.01–$0.02` на комплект): **Уровень 1** — аудит планов (`files` `per_item`: покрытие тем, дубли, верность стеку) → **Уровень 2** — пакетный скрининг всех глав за 1 батч (человечность vs AI-slop, сухое 3-е лицо, перегруз списками, структура Markdown, обёртка картинок, PII) → **Уровень 3** — визуальный QA инфографик и скриншотов (`media`, `low → high/ultra_high`: кириллица, стрелки, единство стиля, PII) + прямой осмотр глазами. Готовые рубрики — в `references/content-and-docs-qa-funnel.md`.

## Карта файлов навыка

| Файл | Назначение |
|---|---|
| `SKILL.md` | Вход, рабочий цикл, контракты, примеры, пресеты и маршруты к воронкам. |
| `references/visual-ui-qa-funnel.md` | 2-слойная воронка визуального UI QA: staging в `<DECIDE_ALLOWED_ROOT>/.tmp/<run_id>/`, `Full (medium)` + `1:1 Macro (ultra_high)`, калибровка рубрики и JSON-шаблон mixed `parts`. |
| `references/content-and-docs-qa-funnel.md` | 3-уровневая воронка QA документации, статей и серий иллюстраций: планы → тексты (человечность, стиль, структура, PII) → визуальный QA инфографик и скриншотов. |
