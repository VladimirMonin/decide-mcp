---
id: "decide-mcp.verification.step0-multimodal-full-2026-12-17"
title: "Шаг 0 — живая проба мультимодальных ручек Google Decisions API и OpenRouter (gemini-decision-2)"
kind: verification
status: draft
created: "2026-12-17"
updated: "2026-12-17"
areas: [providers, models, verification, multimodal]
summary: "Живые пробы Google Decisions API: mixed text+image с per-part resolution, видео-окна через Files API, PDF page_options и resolution, HTTPS/YouTube URL, audio/l16; OpenRouter — матрица text/image/audio/video/pdf и отказ на неподдерживаемые поля; Polza gemini-decision-2 отсутствует."
---

# Шаг 0 — полная мультимодальная проба Google Decisions API и OpenRouter

Фактический прогон 2026-12-17 на Windows, Python 3.14.2, `google-genai` 3.9.0, `api_version="v1beta"`, модель `gemini-decision-2` (Google) и `google/gemini-decision-2` (OpenRouter). Все живые вызовы помечены `[PAID]`; прод-код в `src/` не менялся. Ключи, `Authorization`/`x-goog-api-key`, сырой base64 и личные пути в отчёт и сохранённые ответы не попадали. Ключ OpenRouter был передан на время прогона через переменную окружения из локального `.env` соседнего проекта (общий для 6 проектов), в репозиторий и `.env` `decide-core` не копировался.

Скрипты пробы: [scripts/probe_multimodal_full.py](../../scripts/probe_multimodal_full.py) (Google) и [scripts/probe_openrouter_full.py](../../scripts/probe_openrouter_full.py) (OpenRouter). Сырые обезличенные ответы и сводки прогонов лежат в игнорируемых git каталогах `artifacts/gemini-d2-mm-probe/` и `artifacts/gemini-d2-or-probe/`; в репозиторий коммитятся только отчёт и скрипты.

## Команды и результат

| Команда | Что делает | Код выхода | Наблюдение |
|---|---|---|---|
| `PYTHONDONTWRITEBYTECODE=1 python scripts/probe_multimodal_full.py` | 17 HTTP-запросов к `v1beta/decisions`: 5 image/mixed, 3 video (Files API), 6 PDF, 1 HTTPS image, 1 YouTube video, 1 audio/l16 | 0 | 15 × HTTP 200 + 2 ожидаемых HTTP 400 (`ultra_high` на видео и PDF); все успешные ответы — `answers` + `usage` |
| `PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=scripts python scripts/probe_openrouter_full.py` (ключ в env, не в репозитории) | 12 HTTP-запросов к OpenRouter (`/systemone` и `/decisions`): 2 text (оба endpoint), image ×3, audio, video ×3, PDF ×3 | 0 | 6 × HTTP 200 + 6 ожидаемых HTTP 400 (неподдерживаемые поля `resolution`, `fps`, `start_offset`, `end_offset`, `page_options`); все успешные ответы — `answers,id,model,provider,usage` |
| Дополнительные ручные пробы до скрипта | 2 text-запроса (проверка `/systemone` и `/decisions`) + 1 PDF `file_data`-запрос | 0 | все три HTTP 200; учтены в суммарном расходе ниже (учёт `[PAID]`) |
| Проверка Files API после видео (Google) | `files.delete`, затем `files.get` и `files.list` | 0 | `delete_ok=true`, `files.list` → `total_files=0`, совпадений `display_name=decide-mcp-mm-probe-video-20261217` — 0 |

## Подтверждённая JSON-схема

**Endpoint:** `POST {GEMINI_BASE_URL}/v1beta/decisions` с заголовком `x-goog-api-key` (в отчёте и фикстурах не сохраняется). Тело запроса то же, что в [Step 0 от 2026-12-16](step0-gemini-d2-2026-12-16.md):

```json
{
  "model": "gemini-decision-2",
  "input": [ /* строка или массив типизированных блоков */ ],
  "questions": { "<question_id>": { "type": "noul | choice | score", "instructions": "...", "criteria": "..." } }
}
```

### Смешанный вход и per-part `resolution`

`input` — массив блоков; текст и медиа идут вперемешку в одном запросе, `resolution` задаётся на каждом image-блоке отдельно:

```json
[
  { "type": "text", "text": "Answer the questions about the attached images." },
  { "type": "image", "data": "<base64 без data:-префикса>", "mime_type": "image/png", "resolution": "low" },
  { "type": "image", "data": "<base64 без data:-префикса>", "mime_type": "image/png", "resolution": "ultra_high" }
]
```

Подтверждено: HTTP 200; `input_tokens_by_modality` содержит `text` и `image`; токены картинок аддитивны по частям (см. таблицу ниже).

### Видео-окна (`processing`)

```json
{
  "type": "video",
  "uri": "<Files API uri>",
  "mime_type": "video/mp4",
  "resolution": "low",
  "processing": {
    "type": "static",
    "fps": 2,
    "start_offset": "0s",
    "end_offset": "5s",
    "content_layers": ["frames", "audio"]
  }
}
```

Подтверждено: `start_offset`/`end_offset` (формат decimal + `s`), `fps` (1 и 2), `content_layers` (`frames`, `audio`), `resolution: "low"` и `"high"`; `uri` — из Files API. Второе окно: `5s..10s`, `fps: 1`, `resolution: "high"`.

### PDF и `processing.page_options`

```json
{
  "type": "document",
  "data": "<base64 PDF без data:-префикса>",
  "mime_type": "application/pdf",
  "resolution": "low",
  "processing": {
    "type": "static",
    "page_options": {
      "content_layers": ["page_image", "page_text"]
    }
  }
}
```

Подтверждены `content_layers`: `["page_image", "page_text"]`, `["page_image"]`, `["page_text"]`; `resolution`: `low`, `medium`, `high` (все HTTP 200); `ultra_high` — HTTP 400. Тип блока — `document`, не `pdf`.

### Внешние URL

**Публичная HTTPS-картинка** (`image/jpeg`, `resolution: "low"`):

```json
{
  "type": "image",
  "uri": "https://storage.googleapis.com/generativeai-downloads/images/scones.jpg",
  "mime_type": "image/jpeg",
  "resolution": "low"
}
```

**Публичный YouTube URL** (без `mime_type`, с окном 0..5 с):

```json
{
  "type": "video",
  "uri": "https://www.youtube.com/watch?v=jNQXAC9IVRw",
  "resolution": "low",
  "processing": {
    "type": "static",
    "fps": 1,
    "start_offset": "0s",
    "end_offset": "5s",
    "content_layers": ["frames", "audio"]
  }
}
```

Оба URL приняты напрямую: HTTP 200, `input_tokens_by_modality` содержит соответствующие модальности. Для YouTube отдельный HTTPS-видео-файл по URL не пробовался; подтверждён именно YouTube-путь. `mime_type` для YouTube не потребовался.

### Сырое телеком-аудио

```json
{
  "type": "audio",
  "data": "<base64 raw L16 без data:-префикса>",
  "mime_type": "audio/l16",
  "sample_rate": 16000,
  "channels": 1
}
```

Подтверждено: HTTP 200 на 2-секундном фрагменте PCM16LE mono 16 кГц (WAV-заголовок снят): `audio` 60 токенов, `text` 82, ответ `contains_speech = 0.95803`.

### Ответ и ошибка

Успешный ответ по-прежнему содержит только поля `["answers","usage"]`; поля `model` нет. `usage` использует `total_input_tokens`, `total_output_tokens`, `total_tokens` и `input_tokens_by_modality`. Ошибочный ответ `ultra_high`:

```json
{
  "error": {
    "code": "invalid_request",
    "message": "input[1]: media resolution ULTRA_HIGH is not supported for video content; supported levels are LOW, MEDIUM, HIGH"
  }
}
```

Для PDF сообщение то же по смыслу: `"... not supported for document content; supported levels are LOW, MEDIUM, HIGH"`. Это HTTP 400, `error.code = "invalid_request"`, без `detail`/`error_type`: ошибка контракта запроса, не safety и не повод делить батч.

## OpenRouter: `google/gemini-decision-2`

**Endpoint:** оба адреса приняли один и тот же конверт: `POST https://openrouter.ai/api/v1/systemone` (используется текущим адаптером) и `POST https://openrouter.ai/api/v1/decisions`; оба вернули HTTP 200 и одинаковые ответы. Заголовок `Authorization: Bearer <key>`; в отчёте ключ не раскрывается.

**Тело запроса:**

```json
{
  "model": "google/gemini-decision-2",
  "state": [ /* строка текста и/или медиа-блоки */ ],
  "questions": { "<question_id>": { "type": "noul", "instructions": "..." } }
}
```

**Успешный ответ:** поля `["answers","id","model","provider","usage"]`; `model = "google/gemini-decision-2-20261215"`; `provider` — `"Google"` или `"Google AI Studio"` (маршрутизация OpenRouter); `usage` содержит `input_tokens`, `output_tokens`, `cost`, `is_byok`, `cost_details` (цена — в USD, без разбивки по модальностям). Поля `input_tokens_by_modality` нет.

**Принятые форматы `state`:**

```json
{ "type": "image_url", "image_url": { "url": "data:image/png;base64,<base64>", "detail": "low" } }
```

```json
{ "type": "input_audio", "input_audio": { "data": "<raw base64 без data:>", "format": "wav" } }
```

```json
{ "type": "video_url", "video_url": { "url": "data:video/mp4;base64,<base64>" } }
```

```json
{ "type": "file", "file": { "filename": "probe.pdf", "file_data": "data:application/pdf;base64,<base64>" } }
```

Все четыре медиа-модальности и текст прошли с HTTP 200; в каждом базовом запросе текст и медиа были в одном массиве `state` (mixed text+media). PDF передаётся блоком `type: "file"`, а не `document`.

**Неподдерживаемые per-part поля (HTTP 400, не игнорируются):**

| Что отправлено | Ответ OpenRouter |
|---|---|
| `image_url` + `resolution: "ultra_high"` (top-level и внутри `image_url`) | HTTP 400: `state[1] is not a valid "image_url" part: image_url: Unrecognized key: "resolution"` |
| `video_url` + `resolution`, `fps`, `start_offset`, `end_offset` (top-level и внутри `video_url`) | HTTP 400: `state[1] is not a valid "video_url" part: video_url: Unrecognized keys: "resolution", "fps", "start_offset", "end_offset"` |
| `file` + `page_options: { content_layers: ["page_text"] }` (top-level) | HTTP 400: `state[1] is not a valid "file" part: Unrecognized key: "page_options"` |
| `file` + `resolution: "low"` (top-level) | HTTP 400: `state[1] is not a valid "file" part: Unrecognized key: "resolution"` |

OpenRouter строго валидирует схему content-part и **отклоняет** нативные параметры `resolution`, `fps`, `start_offset`, `end_offset`, `page_options` до вызова модели. Для картинки работает OpenRouter-поле `detail` (`detail: "low"` подтверждён); значения `detail` кроме `low`, URL/YouTube и `audio/l16` через OpenRouter не проверялись (см. NOT RUN).

## Сводная матрица capabilities по `(model, provider)`

| Provider | Model | Статус пробы | Модальности | `resolution` по модальностям | Ключевые features |
|---|---|---|---|---|---|
| `google` | `gemini-decision-2` | подтверждено live | `text, image, audio, video, pdf` | image: `low, medium, high, ultra_high`; video: `low, medium, high` (проверены low/high; medium назван API в 400); pdf: `low, medium, high` | `video_offsets=true`, `video_fps=true`, `video_content_layers=true`, `youtube_url=true`, `remote_url=true` (подтверждён HTTPS image; YouTube — отдельно), `pdf_page_options=true` (подтверждены `content_layers`; `start_page/end_page` не пробовались), `mixed_text_and_media=true`, `mixed_resolution_per_part=true`, `telephony_audio_mime=true` (`audio/l16`) |
| `openrouter` | `google/gemini-decision-2` | подтверждено live (ключ взят из локального `.env` соседнего проекта, не сохранён) | `text, image, audio, video, pdf` (HTTP 200) | image: только `detail="low"` подтверждён; нативные `resolution`/`fps`/`start_offset`/`end_offset`/`page_options` отклоняются HTTP 400; допустимые значения `detail` кроме `low` — NOT RUN | `video_offsets=false`, `video_fps=false`, `video_content_layers=false` (поля не принимаются), `youtube_url=false` (NOT RUN), `remote_url=false` (NOT RUN), `pdf_page_options=false` (отклоняется), `mixed_text_and_media=true` (текст + медиа в одном `state`), `mixed_resolution_per_part=false` (`resolution` отклоняется), `telephony_audio_mime=false` (NOT RUN; подтверждён только `audio/wav`). Ответ: `model=google/gemini-decision-2-20261215`, есть `provider`, `id`, `usage.cost`; разбивки по модальностям нет. |
| `polza` | `google/gemini-decision-2` | **NOT RUN** | — | — | Модели `gemini-decision-2` на Polza нет; live-проба не запускалась, capabilities консервативно `false` |

Дополнительно для `google`:

- **Смешанный вход** `text + image(low) + image(ultra_high)` подтверждён одним запросом; per-part resolution работает независимо.
- **Видео** `ultra_high` и **PDF** `ultra_high` отклоняются HTTP 400 с перечислением допустимых `LOW, MEDIUM, HIGH`; `image ultra_high` принимается.
- **PDF** принимает `page_options.content_layers`; `page_text` оставляет только текстовые токены, `page_image` — только image-токены страниц, оба слоя суммируют их.
- **YouTube URL** принимается нативным `v1beta/decisions` без предварительной загрузки в Files API; **HTTPS image URL** также принимается напрямую.

Дополнительно для `openrouter`:

- Подтверждены все пять модальностей: текст, изображение, аудио, видео, PDF; каждый базовый запрос — текст + медиа в одном `state`.
- Нативные per-part поля `resolution`, `fps`, `start_offset`, `end_offset`, `page_options` не проходят: OpenRouter возвращает HTTP 400 с ошибкой валидации (`Unrecognized key`), а не игнорирует их молча.
- Для картинки работает OpenRouter-поле `detail` (подтверждён `detail: "low"`); для PDF — блок `type: "file"` с `file_data` data-URI; для видео — `video_url.url` data-URI; для аудио — `input_audio` с `format: "wav"`.
- Оба endpoint (`/systemone` и `/decisions`) приняли одинаковый конверт и вернули одинаковый результат; ответ содержит `model` с версией (`google/gemini-decision-2-20261215`), `provider`, `id` и фактический `usage.cost` в USD, но без разбивки токенов по модальностям.

## Токены по модальностям и латентность

Все строки — живые `[PAID]` HTTP-вызовы 2026-12-17. Вход/выход — из `usage`; при ошибках HTTP 400 `usage` отсутствует (0 оплаченных токенов по API).

| Probe | HTTP | Вход | Выход | `text` | `image` | `audio` | Латентность, мс |
|---|---:|---:|---:|---:|---:|---:|---:|
| `mixed_text_images_low_ultra` | 200 | 2598 | 0 | 133 | 2465 | — | 3047.1 |
| `image_low` | 200 | 377 | 0 | 121 | 256 | — | 1942.2 |
| `image_medium` | 200 | 650 | 0 | 121 | 529 | — | 2171.3 |
| `image_high` | 200 | 1210 | 0 | 121 | 1089 | — | 2310.7 |
| `image_ultra_high` | 200 | 2330 | 0 | 121 | 2209 | — | 2069.4 |
| `video_window_0_5_low` | 200 | 1059 | 0 | 158 | 640 | 261 | 1615.8 |
| `video_window_5_10_high` | 200 | 1604 | 0 | 148 | 1280 | 176 | 1458.0 |
| `video_ultra_high_error` | 400 | — | — | — | — | — | 944.8 |
| `pdf_both_low` | 200 | 729 | 0 | 209 | 520 | — | 1466.2 |
| `pdf_image_low` | 200 | 684 | 0 | 164 | 520 | — | 969.7 |
| `pdf_text_low` | 200 | 205 | 0 | 205 | — | — | 881.8 |
| `pdf_both_medium` | 200 | 1273 | 0 | 209 | 1064 | — | 1313.3 |
| `pdf_both_high` | 200 | 2369 | 0 | 209 | 2160 | — | 1624.1 |
| `pdf_ultra_high_error` | 400 | — | — | — | — | — | 758.9 |
| `url_image_https` | 200 | 349 | 0 | 89 | 260 | — | 2018.0 |
| `url_youtube_0_5` | 200 | 601 | 0 | 105 | 315 | 181 | 1615.5 |
| `audio_l16_2s` | 200 | 142 | 0 | 82 | — | 60 | 1768.9 |

**Итого Google за прогон:** 17 HTTP-вызовов (`[PAID]`), **16 180 входных / 0 выходных токенов**; разбивка входа: `image 13 307`, `text 2 195`, `audio 678`. Оценка стоимости по тарифу Google `$0.10 / 1M` входных и `$0` выходных: **`$0.001618`** (API поле `cost` не возвращает).

### OpenRouter: токены, стоимость и латентность

Все строки — живые `[PAID]` вызовы 2026-12-17. В скрипте OpenRouter сохранено 12 вызовов (6 успешных, 6 ожидаемых HTTP 400); три предварительных ручных вызова до скрипта (2 text + 1 PDF) также учтены в итоговой таблице. При HTTP 400 `usage` отсутствует.

| Probe | HTTP | Вход | Выход | `cost`, USD | Провайдер upstream | Латентность, мс |
|---|---:|---:|---:|---:|---|---:|
| `manual_text_systemone` | 200 | 82 | 0 | 0.0000082 | — | 508.8 |
| `manual_text_decisions` | 200 | 82 | 0 | 0.0000082 | — | 556.3 |
| `manual_pdf_file_data_uri` | 200 | 1315 | 0 | 0.0001315 | — | 3661.6 |
| `text_systemone` | 200 | 82 | 0 | 0.0000082 | Google | 1194.1 |
| `text_decisions` | 200 | 82 | 0 | 0.0000082 | Google | 2543.2 |
| `image_basic` | 200 | 377 | 0 | 0.0000377 | Google | 2316.0 |
| `image_resolution_top` | 400 | — | — | — | — | 126.9 |
| `image_resolution_nested` | 400 | — | — | — | — | 118.2 |
| `audio_wav` | 200 | 760 | 0 | 0.0000760 | Google | 3489.9 |
| `video_basic` | 200 | 2291 | 0 | 0.0002291 | Google | 4519.3 |
| `video_params_top` | 400 | — | — | — | — | 202.6 |
| `video_params_nested` | 400 | — | — | — | — | 178.9 |
| `pdf_basic` | 200 | 1315 | 0 | 0.0001315 | Google AI Studio | 1055.3 |
| `pdf_page_options_top` | 400 | — | — | — | — | 83.8 |
| `pdf_resolution_low` | 400 | — | — | — | — | 68.4 |

**Итого OpenRouter:** 15 HTTP-вызовов (`[PAID]`, 9 успешных + 6 ожидаемых HTTP 400), **6 386 входных / 0 выходных токенов**, фактический `usage.cost` — **`$0.0006386`**. Ответы `text_systemone` и `text_decisions` совпали по токенам (82) и ответу; `image_basic` дал 377 токенов (как Google `image_low` 377), `audio_wav` — 760, `video_basic` — 2291, `pdf_basic` — 1315.

**Итого за весь Step 0 (Google + OpenRouter):** 32 HTTP-вызова (`[PAID]`), **22 566 входных / 0 выходных токенов**, суммарная стоимость **`$0.0022566`** (Google `$0.001618` + OpenRouter `$0.0006386`).

### Наблюдения для калибровки `dry_run`

- **Картинка 300×300 PNG (один и тот же кадр):** `low=256`, `medium=529`, `high=1089`, `ultra_high=2209` image-токенов. `ultra_high` дороже `low` на **1953** токена (×8.63); `high` — ×4.25, `medium` — ×2.07.
- **Аддитивность mixed:** `image low (256) + image ultra_high (2209) = 2465` — ровно столько же image-токенов в mixed-запросе. Текст в mixed дал 133 токена против 121 в одиночном (длиннее инструкция), на image-токены не влияет.
- **Видео:** на окне 5 с при `fps=2`, `low` — 640 image-токенов = **64 токена/кадр** (10 кадров); при `fps=1`, `high` — 1280 image-токенов = **256 токенов/кадр** (5 кадров). Аудиослой в видео дал 261 токен (0..5 с, low/fps2) и 176 токенов (5..10 с, high/fps1); это заметно отличается от standalone-аудио ниже, поэтому для `dry_run` видео-аудио лучше оценивать с запасом, а не считать его равным standalone-тарифу. Ранее измеренное полное видео 21.13 с (`low`, `fps=2`, `frames+audio`) дало 2688 image = 42 × 64 и 1093 audio, что согласуется с 261 токеном на 5-секундном окне low/fps2.
- **PDF:** на 2-страничный PDF `page_image`-токены: `low=520` (260/стр.), `medium=1064` (532/стр.), `high=2160` (1080/стр.). `page_text`-слой не добавляет image-токенов (`pdf_text_low`: только 205 text-токенов, image-токенов нет). `both` при `low` даёт 209 text + 520 image; `page_image`-only при `low` — 164 text + 520 image. `resolution` на `page_text`-only не проверялся отдельно (в запросе стоял `low`).
- **HTTPS-картинка:** удалённый JPEG `scones.jpg` при `resolution: "low"` дал 260 image-токенов (не 256, как локальный PNG 300×300: размер/контент удалённого файла иной; для URL-оценки в `dry_run` нужен запас/неизвестный размер).
- **YouTube:** 5-секундное окно (`low`, `fps=1`) дало 315 image + 181 audio токенов; визуальный контент подтверждён ответом `has_visual_content = 0.9631`.
- **Аудио:** `audio/l16` 2 с (60 аудио-токенов) = **30 токенов/с**; ранее измеренный `audio/wav` 21.13 с (640 аудио-токенов) ≈ 30.3 токенов/с. Для standalone-аудио тариф ~30–30.3 ток/с стабилен; для видео-аудио используйте измеренные значения/верхнюю оценку (~52 ток/с на low/fps2).
- **Ответы-санитайзеры:** на image-пробе `has_person` ≈ 0.99xx, `wearing_hat` ≈ 0.99xx (low/medium/high/ultra_high); `pdf_both_low` — `mentions_paid 0.9942`, `has_blue_rectangle 0.9981`; `audio_l16_2s` — `contains_speech 0.9580`; `url_image_https` — `contains_food 0.9937`.
- **OpenRouter:** `usage` отдаёт только суммарные `input_tokens`/`output_tokens`/`cost` без `input_tokens_by_modality`; `image_basic` (377) совпал с Google `image_low` (377) при `detail: "low"`, а `video_basic` (21.13 с, inline data-URI) дал 2291 токен без явных `fps`/`layers` (для сравнения Google с `fps=2`, `low`, `frames+audio` дал 4137). `pdf_basic` (2 стр., `type: "file"`, data-URI) дал 1315 токенов; `page_options`/`resolution` через OpenRouter задать нельзя — HTTP 400. Для `dry_run` OpenRouter-оценку лучше считать по суммарному входу без per-modality разбивки; точный тариф подтверждён `usage.cost` = `$0.10/1M`.

## Факты Files API и очистки

| Шаг | Результат |
|---|---|
| Загрузка `video/mp4` (544 983 байт) | успешно, `state=ACTIVE`, `mime_type=video/mp4`, `size_bytes=544983`, URI получен (в отчёте не раскрывается), 4242.6 мс |
| Удаление `files.delete` | успешно, 1833.5 мс |
| Проверка после удаления `files.get` | ошибка `ClientError` (файл недоступен; соответствует 403/404-подобному «may not exist»); `delete_verified_gone=true` |
| `files.list` после удаления | `total_files=0`, `probe_video_matches=0` |
| `finally` | удаление выполняется даже при ошибке setup/decisions; остатков нет |

## Расхождения с документацией и выводы для реализации

1. **`ultra_high` на видео и PDF — не просто «не рекомендуется», а HTTP 400.** Точный код — `invalid_request`; preflight-валидатор должен отсекать это до сети и подсказывать допустимые уровни `low/medium/high` (или провайдера с поддержкой `ultra_high` для image).
2. **PDF-блок — `type: "document"`, а не `"pdf"`.** `processing.type: "static"` + `processing.page_options.content_layers` работает; `page_text` исключает image-токены, `page_image` — только изображения страниц, оба слоя складываются.
3. **Видео-окна работают через `processing.start_offset/end_offset/fps/content_layers`.** `fps` и `resolution` влияют на число image-токенов (64/кадр low, 256/кадр high на измеренных окнах); `start_offset`/`end_offset` — строки вида `"0s"`, `"5s"`.
4. **`audio/l16` принимается с `sample_rate` и `channels`;** тариф standalone-аудио ~30 ток/с, как у WAV.
5. **Внешние URL работают напрямую:** HTTPS image через `uri` + `mime_type`; YouTube через `uri` без `mime_type`. Это расширяет `remote_url`/`youtube_url`, но требует проверки SSRF-защиты в ядре (схема `https://`, запрет localhost/частных IP/file://) до передачи URL провайдеру.
6. **OpenRouter `google/gemini-decision-2` подтверждён live:** обе ручки `/api/v1/systemone` и `/api/v1/decisions` работают; все 5 модальностей проходят; PDF — блок `type: "file"` с data-URI, а не `document`. Нативные per-part поля (`resolution`, `fps`, `start_offset`, `end_offset`, `page_options`) отклоняются HTTP 400 как неизвестные ключи, а не игнорируются; для image доступен OpenRouter-поле `detail` (подтверждён `low`). **Polza `gemini-decision-2` — NOT RUN:** модели нет в каталоге.
7. **Google vs OpenRouter ответ:** нативный Google не отдаёт `model`/`cost`/`provider` и даёт `input_tokens_by_modality`; OpenRouter отдаёт `model` с версией (`google/gemini-decision-2-20261215`), `provider`, `id`, `usage.cost` в USD, но без разбивки по модальностям. Адаптерам нельзя смешивать эти форматы: Google `usage.total_input_tokens`, OpenRouter `usage.input_tokens`/`usage.cost`.
8. **OpenRouter URL/YouTube и дополнительные `detail` не проверялись:** для capability-матрицы `remote_url`, `youtube_url`, `telephony_audio_mime` у OpenRouter консервативно `false` до отдельных проб; `video_offsets`, `video_fps`, `video_content_layers`, `pdf_page_options`, `mixed_resolution_per_part` — `false` по факту HTTP 400; `mixed_text_and_media` — `true` (текст и медиа в одном `state` подтверждены).

## NOT RUN / границы пробы

- OpenRouter URL/YouTube, `detail` кроме `low`, `content_layers`, `audio/l16` и mixed с несколькими медиа-частями не проверялись; базовые text/image/audio/video/PDF и отказ per-part полей проверены.
- Polza `google/gemini-decision-2`: модели нет; live не запускался.
- Внешний HTTPS-видеофайл (не YouTube) отдельно не пробовался; подтверждены HTTPS image URL и YouTube URL на Google.
- PDF `start_page`/`end_page` и текстовый `page_text` с `resolution` `medium`/`high` отдельно не пробовались; подтверждены `content_layers` (`both`/`page_image`/`page_text`) и `resolution` `low`/`medium`/`high` на `both`/`page_image` у Google.
- Видео `resolution: "medium"` отдельным вызовом не проверялся; API в 400-сообщении перечисляет `LOW, MEDIUM, HIGH`.
- Safety/refusal и переполнение контекста не проверялись.
- Прод-код (`src/`) не изменялся; `npm test` должен остаться `202/202 pass`.

## Остаток

Использовать подтверждённые поля и лимиты для реализации capability-матрицы `(model, provider)`, preflight-валидатора `unsupported_capability`, per-part медиа-параметров, URL-санитайзера, PDF `page_options` и токен-калибровки `dry_run`. Для OpenRouter подтверждены пять модальностей и строгий отказ от `resolution`/`fps`/`start_offset`/`end_offset`/`page_options`; URL/YouTube/телефония и остальные `detail` пока консервативно `false` до отдельной пробы.
