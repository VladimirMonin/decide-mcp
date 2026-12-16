---
id: "decide-mcp.verification.step0-gemini-d2-2026-12-16"
title: "Шаг 0 — probe нативного Google Decisions API (gemini-decision-2, v1beta)"
kind: verification
status: draft
created: "2026-12-16"
updated: "2026-12-16"
areas: [providers, models, verification, multimodal]
summary: "Живые ответы gemini-decision-2 через google-genai 3.9.0 (v1beta): текст, изображение low/medium, сырое аудио, видео через Files API, ошибка MIME и точная схема медиа-блоков."
---

# Шаг 0 — probe Gemini Decision 2 (Google Decisions API, v1beta)

Фактический прогон 2026-12-16 на Windows, Python 3.14.2, `google-genai` 3.9.0, `api_version="v1beta"`, модель `gemini-decision-2`. Все живые вызовы помечены `[PAID]`; независимая приёмка не проводилась. Ключи, `Authorization` и пути к пользовательским файлам в фикстуры и вывод не попадали.

## Команды и результат

| Команда | Что делает | Код выхода | Наблюдение |
|---|---|---|---|
| `python scripts/probe_gemini_d2.py --only text` | текстовый probe | 0 | `[PAID]`, HTTP 200, 274 вх. / 0 вых. токенов, 1108.6 мс |
| `python scripts/probe_gemini_d2.py --only image,audio,video,error` | image low/medium, аудио, видео через Files API, ошибка MIME | 0 | `[PAID]`, 4 × HTTP 200 + ожидаемый HTTP 400 |
| `python scripts/gen-probe-media.mjs` | синтетические PNG/WAV/MP4 для Step 0.1 | 0 | 3 файла созданы; в платных probe не отправлялись |
| Проверка Files API после прогона | `files.get` и `files.list` после `files.delete` | 0 | файл удалён: `files.list` — 0 файлов, совпадений `display_name` — 0 |

Медиа-артефакты прогона (не в `fixtures/`): `artifacts/gemini-d2-probe/source.mp4` (21.13 с, 300×300, AV1 + AAC, 544 983 байт), `artifacts/gemini-d2-probe/frame_mid.png` (кадр на 10.5 с, 300×300 PNG, 80 480 байт), `artifacts/gemini-d2-probe/audio.wav` (16 кГц mono PCM16, 676 238 байт).

Сырые ответы (обезличенные, без путей и base64):

- `fixtures/google-gemini-d2-text.json`
- `fixtures/google-gemini-d2-image-low.json`
- `fixtures/google-gemini-d2-image-medium.json`
- `fixtures/google-gemini-d2-audio.json`
- `fixtures/google-gemini-d2-video-files.json`
- `fixtures/google-gemini-d2-error-octet-stream.json`
- `fixtures/google-gemini-d2-summary.json`

## Фактический endpoint и JSON-схема

**Endpoint:** `POST https://generativelanguage.googleapis.com/v1beta/decisions` — подтверждён полем `url` сырого ответа на всех шести вызовах. SDK шлёт тело вида:

```json
{
  "model": "gemini-decision-2",
  "input": "<строка или массив блоков>",
  "questions": { "<question_id>": { "...": "..." } }
}
```

Для текста `input` может быть обычной строкой. Для медиа использовался массив типизированных блоков в верхнем уровне `input`:

```json
[
  { "type": "text", "text": "Answer the questions about the attached image." },
  {
    "type": "image",
    "data": "<base64 без data:-префикса>",
    "mime_type": "image/png",
    "resolution": "low"
  }
]
```

```json
{
  "type": "audio",
  "data": "<base64 без data:-префикса>",
  "mime_type": "audio/wav"
}
```

```json
{
  "type": "video",
  "uri": "<Files API URI>",
  "mime_type": "video/mp4",
  "resolution": "low",
  "processing": {
    "type": "static",
    "content_layers": ["frames", "audio"],
    "fps": 2
  }
}
```

Вопросы:

```json
{
  "noul":  { "type": "noul",  "instructions": "..." },
  "choice": { "type": "choice", "instructions": "...", "criteria": { "key": "описание" } },
  "score": { "type": "score",  "instructions": "...", "criteria": ["уровень 0", "уровень 1", "уровень 2"] }
}
```

**Фактические поля ответа:** только `answers` и `usage`. Поля `model` в сыром JSON нет; `usage` использует имена `total_tokens`, `total_input_tokens`, `total_output_tokens` и разбивку `input_tokens_by_modality: [{ modality, tokens }]`. Поля стоимости (`cost`) API не возвращает. SDK-парсер `raw.parse()` успешно разобрал все 5 успешных ответов.

Формат ошибки (HTTP 400, неверный MIME):

```json
{
  "error": {
    "message": "Unsupported mime_type 'application/octet-stream' in image content. Only image/* MIME types are supported.",
    "code": "invalid_request"
  }
}
```

## Текстовая проба

| Вопрос | Тип | Ответ | `confidence` |
|---|---|---|---|
| `has_cat` | `noul` | `noul = 0.98885667` | `0.98885667` |
| `has_dog` | `noul` | `noul = 0.00943153` | `0.99056847` |
| `animal` | `choice` | `cat`; `probabilities = {cat: 0.99628483, dog: 0.00115724, bird: 0.00131199, other: 0.00124593}` | `0.99628483` |
| `clarity` | `score` | `score = 1.94750555`; `probabilities = {0: 0.00633423, 1: 0.03982600, 2: 0.95383978}`; `legend = {0: "Hard to understand", 1: "Somewhat clear", 2: "Completely clear"}` | `0.89985741` |

- `noul` вышел за старый зажим `[0.01, 0.99]`: `0.00943153 < 0.01`; диапазон `[0, 1]` подтверждён.
- Для `score` `confidence = 0.89985741` не равно `max(probabilities) = 0.95383978` — spread-aware поведение подтверждено.

## Картинка: кадр из середины ролика, `low` vs `medium`

Оба запроса одним PNG 300×300 (`mime_type: "image/png"`).

| Вопрос | Тип | `resolution: "low"` | `resolution: "medium"` |
|---|---|---|---|
| `is_hat_red` | `noul` | `0.01129934` | `0.00734876` |
| `hat_color` | `choice` | `blue`; `p = 0.98436852` (red `0.00237474`, green `0.00154159`, other `0.01171515`) | `blue`; `p = 0.98550003` (red `0.00181688`, green `0.00184447`, other `0.01083861`) |
| `has_coffee_cup` | `noul` | `0.98482022` | `0.98672271` |
| `has_text_on_cup` | `noul` | `0.97369345` | `0.98621597` |

- Токены: `low` — 256 image + 253 text = 509; `medium` — 529 image + 253 text = 782. `medium` стоил на 273 входных токена больше.
- `is_hat_red` ~0 и `hat_color = blue` согласуются с синей шапкой; `has_coffee_cup` ~1; `has_text_on_cup` высок в обоих режимах, `medium` выше на 0.0125.
- Латентность: `low` 1672.8 мс, `medium` 604.0 мс — один замер, по нему нельзя судить о разнице скорости.

## Сырое аудио (без STT)

| Вопрос | Тип | Ответ | `confidence` |
|---|---|---|---|
| `is_new_year_greeting` | `noul` | `0.98663648` | `0.98663648` |
| `has_background_music` | `noul` | `0.03137823` | `0.96862177` |
| `speaker_mood` | `choice` | `warm_friendly`; `p = 0.74760957` (formal_neutral `0.14072965`, other `0.06351645`, sad `0.02610347`, angry `0.02204086`) | `0.74760957` |
| `speech_fluency` | `score` | `score = 2.02217595`; `probabilities = {0: 0.02786598, 1: 0.17139247, 2: 0.55144117, 3: 0.24930038}` | `0.67497079` |

- Токены: 640 audio + 361 text = 1001. API сам разбил модальности в `input_tokens_by_modality`.
- Для `speech_fluency` `confidence = 0.67497079` больше `max(probabilities) = 0.55144117` и не равно ему — ещё одно подтверждение spread-aware `score.confidence`.
- `legend`: `0 — "Сильные запинки и паузы"`, `1 — "Заметные заминки, но речь понятна"`, `2 — "Небольшие заминки"`, `3 — "Идеально ровная речь без заминок"`.

## Видео целиком через Files API

Загрузка `video/mp4` (исходный клип 544 983 байт) через `client.files.upload` c `display_name="gemini-d2-probe-video"`:

| Параметр | Значение |
|---|---|
| Загрузка | успешна, 2822.8 мс |
| `state` | `ACTIVE` (ожидание не потребовалось) |
| `mime_type` / `size_bytes` | `video/mp4` / `544983` |
| `uri` получен | да (в фикстурах заменён на `<redacted Files API uri>`) |
| Удаление `client.files.delete` | успешно, 1349.7 мс |
| Проверка после удаления | `files.get` → `ClientError` HTTP 403 `PERMISSION_DENIED` «…or it may not exist»; `files.list` → 0 файлов, 0 совпадений `display_name` |

Вопросы к видео (`frames` + `audio`, `processing.fps: 2`, `resolution: "low"`):

| Вопрос | Тип | Ответ | `confidence` |
|---|---|---|---|
| `raises_cup_at_end` | `noul` | `0.96797755` | `0.96797755` |
| `audio_matches_video` | `noul` | `0.97581225` | `0.97581225` |
| `video_quality` | `score` | `score = 1.10392406`; `probabilities = {0: 0.03426393, 1: 0.82754807, 2: 0.13818799}` | `0.75234613` |

- Токены видео: 2688 image (кадры) + 1093 audio + 356 text = 4137; `video_quality` `confidence` (`0.75234613`) снова не равно `max(probabilities)` (`0.82754807`).
- `legend`: `0 — "Брак/темно/нечитаемо"`, `1 — "Нормально для кружка/соцсетей"`, `2 — "Студийный свет и картинка"`.
- Исходный AV1/AAC MP4 загрузился и обработался без транскодирования.

## Ошибка неверного MIME

Кадр PNG отправлен с `mime_type: "application/octet-stream"` (inline base64, `resolution: "low"`). Результат: HTTP 400, латентность 174.7 мс, `usage` отсутствует, SDK выбросил `BadRequestError`.

Сырой JSON ошибки — в `fixtures/google-gemini-d2-error-octet-stream.json`:

```json
{
  "error": {
    "message": "Unsupported mime_type 'application/octet-stream' in image content. Only image/* MIME types are supported.",
    "code": "invalid_request"
  }
}
```

В теле ошибки нет числового HTTP-кода, `detail` или `error_type`; код ошибки — строка `invalid_request`. Это ошибка контракта запроса, а не safety-блокировка.

## Usage, модель, латентность и стоимость

| Probe | HTTP | Вход, ток. | Выход, ток. | Разбивка входа | Латентность, мс | `model` в ответе |
|---|---:|---:|---:|---|---:|---|
| text | 200 | 274 | 0 | text 274 | 1108.6 | нет поля |
| image low | 200 | 509 | 0 | text 253, image 256 | 1672.8 | нет поля |
| image medium | 200 | 782 | 0 | text 253, image 529 | 604.0 | нет поля |
| audio | 200 | 1001 | 0 | text 361, audio 640 | 1084.0 | нет поля |
| video Files API | 200 | 4137 | 0 | text 356, image 2688, audio 1093 | 1178.8 | нет поля |
| error MIME | 400 | — | — | — | 174.7 | — |
| **Итого платных** | | **6703** | **0** | | | |

- Тариф по документации: **$0.10 / 1M входных токенов, $0 выходных**. API стоимость не отдаёт (`cost`-поля нет); оценка по тарифу: `6703 / 1 000 000 × $0.10 = $0.0006703` (≈0.06 ₽ при 90 ₽/$). На free tier AI Studio фактическое списание может быть нулевым; прогон всё равно помечен `[PAID]`.
- `model` в сыром ответе отсутствует; `response_fields` у всех успешных вызовов — `["answers", "usage"]`. Для аудита нужно хранить запрошенный ID/версию отдельно, не полагаясь на поле `model` ответа.
- `output_tokens` во всех ответах равен 0; `usage.total_tokens == total_input_tokens`.

## Расхождения с документацией и выводы для адаптера

1. **Нет поля `model` в ответе.** В отличие от Polza System One, нативный `/v1beta/decisions` вернул только `answers` и `usage`. Адаптеру нельзя ждать `response.model`.
2. **Другие имена `usage`.** Используются `total_input_tokens`, `total_output_tokens`, `total_tokens` и `input_tokens_by_modality`; поля `cost` нет. Маппинг в ядро нужно делать явно.
3. **`noul` действительно в `[0, 1]`.** Наблюдались значения `0.00943153` и `0.00734876` ниже прежнего пола `0.01`. `confidence` у `noul` равен `max(noul, 1 - noul)`.
4. **`score.confidence` — не `p_max`.** Три примера: `0.89986` против `p_max 0.95384`; `0.67497` против `p_max 0.55144` (confidence больше `p_max`); `0.75235` против `p_max 0.82755`. Нужно хранить и `confidence`, и `probabilities`.
5. **Ошибка неверного MIME:** HTTP 400 с `{"error":{"message":"...","code":"invalid_request"}}`, без `detail.error_type`. Это ошибка контракта, не safety-блокировка; делить батч и ретраить как токсичный элемент нельзя.
6. **Медиа-блоки:** изображения и аудио передаются inline `data` (base64 без префикса) с точным `mime_type`; видео — через Files API `uri` с `resolution: "low"` и `processing: {"type":"static","content_layers":["frames","audio"],"fps":2}`. Неверный или обобщённый MIME (`application/octet-stream`) отклоняется.
7. **Files API:** небольшой MP4 (544 983 байт) сразу получает `state: ACTIVE`; после `files.delete` повторный `files.get` отдаёт 403 `PERMISSION_DENIED` с формулировкой «or it may not exist», а не 404. Проверка удаления должна учитывать этот формат (или сверяться со списком файлов).
8. **Цена разрешения картинки:** `low` — 256 image-токенов, `medium` — 529 на кадр 300×300 (+273 токена). Разница ответов `low`/`medium` на этом кадре мала (`has_text_on_cup`: 0.9737 → 0.9862).
9. **Видео целиком доезжает:** `raises_cup_at_end = 0.96798` и `audio_matches_video = 0.97581` подтверждают обработку кадров и аудиодорожки; 21.13 с при `fps: 2`, `resolution: "low"` дали 2688 image-токенов и 1093 audio-токена.

## NOT RUN

- **OpenRouter `google/gemini-decision-2`:** `OPENROUTER_API_KEY` в `.env` не задан (пусто/закомментирован), поэтому минимальная проба текста + картинки + аудио/видео через OpenRouter пропущена. Паритет шлюзов не проверялся.
- PDF-вход, `resolution: "high"`/`"ultra_high"`, `processing.page_options`, другие значения `fps`, большие файлы и resumable-upload не проверялись.
- Safety/refusal и переполнение контекста не проверялись.
- Синтетические файлы из Step 0.1 (`probe.png`, `probe.wav`, `probe.mp4`) в платных probe не отправлялись: использованы кадр, WAV и ролик из предоставленного видео.
- Код адаптера и ядра не менялся.

## Остаток

Использовать зафиксированную схему при реализации Google-адаптера: медиа-блоки `image`/`audio`/`video` (inline `data` / Files API `uri`), маппинг `criteria` и `total_input_tokens`, отсутствие `model` в ответе, spread-aware `score.confidence`, разбор `code: "invalid_request"` и проверку удаления Files API. После появления `OPENROUTER_API_KEY` отдельно прогнать минимальную пробу `google/gemini-decision-2` через OpenRouter и дописать в отчёт.
