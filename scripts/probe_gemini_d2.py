#!/usr/bin/env python3
"""One-off [PAID] Step 0 probe for native Google Gemini Decision 2 (v1beta).

Uses the official google-genai Python SDK (decisions + Files API).
Never prints API keys, Authorization headers, or personal file paths.
Saves raw anonymized response JSON to fixtures/.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from google import genai
from google.genai import types

try:
    from google.genai import __version__ as sdk_version
except Exception:  # pragma: no cover
    sdk_version = "unknown"

MODEL = "gemini-decision-2"
API_VERSION = "v1beta"
DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com"
INPUT_USD_PER_1M = 0.10
OUTPUT_USD_PER_1M = 0.0

TEXT_STATE = "The cat is sleeping on the sofa."

TEXT_QUESTIONS = {
    "has_cat": {
        "type": "noul",
        "instructions": "Does the text say that a cat is on the sofa?",
    },
    "has_dog": {
        "type": "noul",
        "instructions": "Does the text say that a dog is on the sofa?",
    },
    "animal": {
        "type": "choice",
        "instructions": "Which animal is sleeping on the sofa?",
        "criteria": {
            "cat": "A cat.",
            "dog": "A dog.",
            "bird": "A bird.",
            "other": "Any other animal or none.",
        },
    },
    "clarity": {
        "type": "score",
        "instructions": "How clear and complete is the sentence?",
        "criteria": [
            "Hard to understand",
            "Somewhat clear",
            "Completely clear",
        ],
    },
}

IMAGE_QUESTIONS = {
    "is_hat_red": {
        "type": "noul",
        "instructions": "Is the person wearing a red hat?",
    },
    "hat_color": {
        "type": "choice",
        "instructions": "What color is the person's hat?",
        "criteria": {
            "blue": "The hat is blue.",
            "red": "The hat is red.",
            "green": "The hat is green.",
            "other": "Another color, or no hat is visible.",
        },
    },
    "has_coffee_cup": {
        "type": "noul",
        "instructions": "Is the person holding a paper coffee cup with a lid?",
    },
    "has_text_on_cup": {
        "type": "noul",
        "instructions": "Is there visible text printed on the cup?",
    },
}

AUDIO_QUESTIONS = {
    "is_new_year_greeting": {
        "type": "noul",
        "instructions": "Is the speaker congratulating someone on the New Year?",
    },
    "has_background_music": {
        "type": "noul",
        "instructions": "Is there background music playing in the audio?",
    },
    "speaker_mood": {
        "type": "choice",
        "instructions": "What is the speaker's mood?",
        "criteria": {
            "warm_friendly": "Warm and friendly.",
            "angry": "Angry or hostile.",
            "sad": "Sad or upset.",
            "formal_neutral": "Formal and neutral.",
            "other": "Any other mood.",
        },
    },
    "speech_fluency": {
        "type": "score",
        "instructions": "How fluent is the speech?",
        "criteria": [
            "Сильные запинки и паузы",
            "Заметные заминки, но речь понятна",
            "Небольшие заминки",
            "Идеально ровная речь без заминок",
        ],
    },
}

VIDEO_QUESTIONS = {
    "raises_cup_at_end": {
        "type": "noul",
        "instructions": (
            "Does the person raise the cup higher in a toast gesture near the end "
            "of the video?"
        ),
    },
    "audio_matches_video": {
        "type": "noul",
        "instructions": (
            "Does the spoken New Year greeting match the festive appearance and "
            "gesture in the video?"
        ),
    },
    "video_quality": {
        "type": "score",
        "instructions": "How is the video quality?",
        "criteria": [
            "Брак/темно/нечитаемо",
            "Нормально для кружка/соцсетей",
            "Студийный свет и картинка",
        ],
    },
}

ERROR_QUESTIONS = {
    "is_hat_red": {
        "type": "noul",
        "instructions": "Is the person wearing a red hat?",
    },
}

ALL_PROBES = ("text", "image", "audio", "video", "error")


def configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8")
            except Exception:
                pass


def load_dotenv_values(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
            value = value[1:-1]
        values[key] = value
    return values


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def safe_endpoint(url: Any) -> str | None:
    if url is None:
        return None
    parsed = urlsplit(str(url))
    if not parsed.scheme or not parsed.netloc:
        return None
    return f"{parsed.scheme}://{parsed.netloc}{parsed.path}"


def b64_file(path: Path) -> str:
    return base64.b64encode(path.read_bytes()).decode("ascii")


def parse_json_text(text: str | None) -> Any:
    if not text:
        return None
    try:
        return json.loads(text)
    except Exception:
        return {"raw_text": text[:4000]}


def extract_error_details(exc: BaseException) -> tuple[int | None, Any, str | None]:
    status: int | None = None
    for attr in ("status_code", "code"):
        value = getattr(exc, attr, None)
        if isinstance(value, int):
            status = value
            break
    raw_text: str | None = None
    for attr in ("body",):
        value = getattr(exc, attr, None)
        if isinstance(value, str) and value.strip():
            raw_text = value
            break
    if raw_text is None:
        resp = getattr(exc, "response", None) or getattr(exc, "raw_response", None)
        if resp is not None:
            try:
                raw_text = resp.text
            except Exception:
                raw_text = None
    details = getattr(exc, "details", None)
    if details is None:
        details = parse_json_text(raw_text)
    if details is None:
        cause = getattr(exc, "__cause__", None)
        if cause is not None and cause is not exc:
            details = parse_json_text(getattr(cause, "body", None))
        if details is None:
            details = {"message": str(exc)[:4000]}
    endpoint = None
    resp = getattr(exc, "response", None) or getattr(exc, "raw_response", None)
    if resp is not None:
        endpoint = safe_endpoint(getattr(resp, "url", None))
    return status, details, endpoint


def observe_answers(raw_json: Any) -> dict[str, Any]:
    if not isinstance(raw_json, dict):
        return {}
    answers = raw_json.get("answers")
    if not isinstance(answers, dict):
        return {}
    observations: dict[str, Any] = {}
    for qid, answer in answers.items():
        if not isinstance(answer, dict):
            continue
        kind = answer.get("type")
        rec: dict[str, Any] = {"type": kind}
        if kind == "noul":
            value = answer.get("noul")
            rec["noul"] = value
            if isinstance(value, (int, float)):
                rec["noul_in_0_1"] = 0.0 <= value <= 1.0
            rec["confidence"] = answer.get("confidence")
        elif kind == "choice":
            rec["choice"] = answer.get("choice")
            probs = answer.get("probabilities")
            rec["probabilities"] = probs
            rec["confidence"] = answer.get("confidence")
            if isinstance(probs, dict):
                rec["probability_sum"] = sum(
                    v for v in probs.values() if isinstance(v, (int, float))
                )
        elif kind == "score":
            rec["score"] = answer.get("score")
            probs = answer.get("probabilities")
            rec["probabilities"] = probs
            rec["legend"] = answer.get("legend")
            rec["confidence"] = answer.get("confidence")
            if isinstance(probs, dict) and probs:
                numeric = [v for v in probs.values() if isinstance(v, (int, float))]
                if numeric:
                    max_prob = max(numeric)
                    rec["max_probability"] = max_prob
                    conf = answer.get("confidence")
                    if isinstance(conf, (int, float)):
                        rec["confidence_equals_max_probability"] = (
                            abs(conf - max_prob) < 1e-9
                        )
        observations[qid] = rec
    return observations


def call_decision(
    client: genai.Client,
    probe_name: str,
    fixture_stem: str,
    out_dir: Path,
    input_payload: Any,
    questions: dict[str, Any],
    request_summary: dict[str, Any],
) -> tuple[dict[str, Any], Path, Any]:
    fixture_name = f"{fixture_stem}.json"
    fixture_path = out_dir / fixture_name
    print(
        f"[PAID] probe={probe_name} model={MODEL} api_version={API_VERSION}",
        flush=True,
    )
    started = time.perf_counter()
    try:
        raw = client.decisions.with_raw_response.create(
            model=MODEL,
            input=input_payload,
            questions=questions,
        )
        latency_ms = round((time.perf_counter() - started) * 1000, 1)
        raw_text = raw.text()
        raw_json = parse_json_text(raw_text)
        endpoint = safe_endpoint(raw.url)
        sdk_parsed = True
        sdk_parse_error = None
        try:
            raw.parse()
        except Exception as exc:  # pragma: no cover - evidence only
            sdk_parsed = False
            sdk_parse_error = type(exc).__name__
        write_json(fixture_path, raw_json if raw_json is not None else {"raw": raw_text})
        usage = raw_json.get("usage") if isinstance(raw_json, dict) else None
        response_model = raw_json.get("model") if isinstance(raw_json, dict) else None
        response_fields = (
            sorted(raw_json.keys()) if isinstance(raw_json, dict) else []
        )
        result = {
            "status": raw.status_code,
            "ok": 200 <= raw.status_code < 300,
            "latency_ms": latency_ms,
            "endpoint": endpoint,
            "raw_file": fixture_name,
            "response_model": response_model,
            "response_fields": response_fields,
            "usage": usage,
            "sdk_parsed": sdk_parsed,
            "sdk_parse_error": sdk_parse_error,
            "request": request_summary,
            "answers": raw_json.get("answers") if isinstance(raw_json, dict) else None,
            "observations": observe_answers(raw_json),
            "prompt_feedback": (
                raw_json.get("prompt_feedback") if isinstance(raw_json, dict) else None
            ),
        }
        if raw_json is None or not isinstance(raw_json, dict):
            result["raw_preview"] = raw_text[:1000]
        print(
            f"{probe_name}: HTTP {raw.status_code} · {latency_ms} ms · "
            f"usage={json.dumps(usage, ensure_ascii=False)}",
            flush=True,
        )
        return result, fixture_path, raw_json
    except Exception as exc:
        latency_ms = round((time.perf_counter() - started) * 1000, 1)
        status, details, endpoint = extract_error_details(exc)
        write_json(fixture_path, details)
        result = {
            "status": status,
            "ok": False,
            "latency_ms": latency_ms,
            "endpoint": endpoint,
            "raw_file": fixture_name,
            "error_type": type(exc).__name__,
            "error": details,
            "request": request_summary,
            "usage": None,
            "response_model": None,
            "response_fields": [],
            "answers": None,
            "observations": {},
        }
        print(
            f"{probe_name}: HTTP {status} FAIL · {latency_ms} ms · "
            f"error={type(exc).__name__}",
            flush=True,
        )
        return result, fixture_path, details


def wait_for_file_active(
    client: genai.Client, uploaded: types.File, timeout_s: float = 60.0
) -> types.File:
    file_obj = uploaded
    deadline = time.monotonic() + timeout_s
    while True:
        state_name = getattr(file_obj.state, "name", None) or str(file_obj.state)
        if state_name == "ACTIVE":
            return file_obj
        if state_name == "FAILED":
            raise RuntimeError("Files API upload entered FAILED state")
        if time.monotonic() >= deadline:
            raise TimeoutError(f"Files API file not ACTIVE after {timeout_s}s: {state_name}")
        time.sleep(1.0)
        file_obj = client.files.get(name=file_obj.name)


def main(argv: list[str] | None = None) -> int:
    configure_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", default="fixtures")
    parser.add_argument("--media-dir", default="artifacts/gemini-d2-probe")
    parser.add_argument("--video", default=None)
    parser.add_argument("--frame", default=None)
    parser.add_argument("--audio", default=None)
    parser.add_argument(
        "--only",
        default=",".join(ALL_PROBES),
        help=f"comma-separated probes: {','.join(ALL_PROBES)}",
    )
    args = parser.parse_args(argv)

    probes = [p.strip() for p in args.only.split(",") if p.strip()]
    unknown = [p for p in probes if p not in ALL_PROBES]
    if unknown:
        parser.error(f"unknown probes: {', '.join(unknown)}")

    root = Path(__file__).resolve().parent.parent
    out_dir = (root / args.out_dir).resolve()
    media_dir = (root / args.media_dir).resolve()
    video_path = Path(args.video).resolve() if args.video else media_dir / "source.mp4"
    frame_path = Path(args.frame).resolve() if args.frame else media_dir / "frame_mid.png"
    audio_path = Path(args.audio).resolve() if args.audio else media_dir / "audio.wav"

    env_values = load_dotenv_values(root / ".env")
    api_key = (os.environ.get("GEMINI_API_KEY") or env_values.get("GEMINI_API_KEY") or "").strip()
    if not api_key:
        print("GEMINI_API_KEY is not set in .env or environment", file=sys.stderr)
        return 2
    base_url = (
        os.environ.get("GEMINI_BASE_URL")
        or env_values.get("GEMINI_BASE_URL")
        or DEFAULT_BASE_URL
    ).strip().rstrip("/")

    for label, path in (("frame", frame_path), ("audio", audio_path)):
        if not path.is_file():
            print(f"missing {label} artifact: {path.name}", file=sys.stderr)
            return 2
    if "video" in probes and not video_path.is_file():
        print("missing video artifact: source.mp4", file=sys.stderr)
        return 2

    client = genai.Client(
        api_key=api_key,
        http_options=types.HttpOptions(
            api_version=API_VERSION,
            base_url=base_url,
        ),
    )

    summary_path = out_dir / "google-gemini-d2-summary.json"
    summary: dict[str, Any] = {}
    if summary_path.exists():
        try:
            summary = json.loads(summary_path.read_text(encoding="utf-8"))
        except Exception:
            summary = {}
    summary.update(
        {
            "provider": "google",
            "model": MODEL,
            "sdk": {
                "package": "google-genai",
                "version": sdk_version,
                "api_version": API_VERSION,
            },
            "endpoint_requested": f"{base_url}/{API_VERSION}/decisions",
            "pricing_usd_per_1m": {
                "input": INPUT_USD_PER_1M,
                "output": OUTPUT_USD_PER_1M,
            },
            "note_cost": (
                "Native Decisions API returned usage tokens but no cost field; "
                "estimated cost uses published $0.10/1M input, $0 output."
            ),
            "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
    )
    summary.setdefault("probes", {})
    out_dir.mkdir(parents=True, exist_ok=True)

    def save_summary() -> None:
        # Recompute token totals across paid HTTP calls recorded in probes.
        total_in = 0
        total_out = 0
        for probe in summary.get("probes", {}).values():
            usage = probe.get("usage") if isinstance(probe, dict) else None
            if isinstance(usage, dict):
                ti = usage.get("total_input_tokens")
                to = usage.get("total_output_tokens")
                if isinstance(ti, int):
                    total_in += ti
                if isinstance(to, int):
                    total_out += to
        summary["totals"] = {
            "total_input_tokens": total_in,
            "total_output_tokens": total_out,
            "estimated_cost_usd": round(
                total_in / 1_000_000 * INPUT_USD_PER_1M
                + total_out / 1_000_000 * OUTPUT_USD_PER_1M,
                8,
            ),
        }
        write_json(summary_path, summary)

    image_b64 = b64_file(frame_path)
    audio_b64 = b64_file(audio_path)

    if "text" in probes:
        result, _, _ = call_decision(
            client,
            "text",
            "google-gemini-d2-text",
            out_dir,
            TEXT_STATE,
            TEXT_QUESTIONS,
            {
                "input_kind": "plain_text_string",
                "input_chars": len(TEXT_STATE),
                "question_ids": sorted(TEXT_QUESTIONS.keys()),
            },
        )
        summary["probes"]["text"] = result
        save_summary()

    if "image" in probes:
        for resolution in ("low", "medium"):
            probe_key = f"image_{resolution}"
            input_payload = [
                {
                    "type": "text",
                    "text": "Answer the questions about the attached image.",
                },
                {
                    "type": "image",
                    "data": image_b64,
                    "mime_type": "image/png",
                    "resolution": resolution,
                },
            ]
            result, _, _ = call_decision(
                client,
                probe_key,
                f"google-gemini-d2-image-{resolution}",
                out_dir,
                input_payload,
                IMAGE_QUESTIONS,
                {
                    "input_blocks": [
                        {"type": "text", "sample": "attached image"},
                        {
                            "type": "image",
                            "mime_type": "image/png",
                            "resolution": resolution,
                            "data_encoding": "inline_base64",
                            "data_bytes": frame_path.stat().st_size,
                        },
                    ],
                    "question_ids": sorted(IMAGE_QUESTIONS.keys()),
                },
            )
            summary["probes"][probe_key] = result
            save_summary()

    if "audio" in probes:
        input_payload = [
            {
                "type": "text",
                "text": "Answer the questions about the attached audio.",
            },
            {
                "type": "audio",
                "data": audio_b64,
                "mime_type": "audio/wav",
            },
        ]
        result, _, _ = call_decision(
            client,
            "audio",
            "google-gemini-d2-audio",
            out_dir,
            input_payload,
            AUDIO_QUESTIONS,
            {
                "input_blocks": [
                    {"type": "text", "sample": "attached audio"},
                    {
                        "type": "audio",
                        "mime_type": "audio/wav",
                        "data_encoding": "inline_base64",
                        "data_bytes": audio_path.stat().st_size,
                    },
                ],
                "question_ids": sorted(AUDIO_QUESTIONS.keys()),
            },
        )
        summary["probes"]["audio"] = result
        save_summary()

    if "video" in probes:
        files_api: dict[str, Any] = {"upload_attempted": True}
        uploaded: types.File | None = None
        try:
            print(
                f"[PAID] probe=video model={MODEL} (Files API upload then decisions)",
                flush=True,
            )
            upload_started = time.perf_counter()
            uploaded = client.files.upload(
                file=str(video_path),
                config=types.UploadFileConfig(
                    mime_type="video/mp4",
                    display_name="gemini-d2-probe-video",
                ),
            )
            files_api["upload_latency_ms"] = round(
                (time.perf_counter() - upload_started) * 1000, 1
            )
            uploaded = wait_for_file_active(client, uploaded)
            state_name = getattr(uploaded.state, "name", None) or str(uploaded.state)
            files_api.update(
                {
                    "uploaded": True,
                    "state": state_name,
                    "mime_type": uploaded.mime_type,
                    "size_bytes": uploaded.size_bytes,
                    "has_uri": bool(uploaded.uri),
                }
            )
            if not uploaded.uri:
                raise RuntimeError("Files API response did not contain uri")
            input_payload = [
                {
                    "type": "text",
                    "text": "Answer the questions about the attached video.",
                },
                {
                    "type": "video",
                    "uri": uploaded.uri,
                    "mime_type": "video/mp4",
                    "resolution": "low",
                    "processing": {
                        "type": "static",
                        "content_layers": ["frames", "audio"],
                        "fps": 2,
                    },
                },
            ]
            result, _, _ = call_decision(
                client,
                "video",
                "google-gemini-d2-video-files",
                out_dir,
                input_payload,
                VIDEO_QUESTIONS,
                {
                    "input_blocks": [
                        {"type": "text", "sample": "attached video"},
                        {
                            "type": "video",
                            "uri": "<redacted Files API uri>",
                            "mime_type": "video/mp4",
                            "resolution": "low",
                            "processing": {
                                "type": "static",
                                "content_layers": ["frames", "audio"],
                                "fps": 2,
                            },
                        },
                    ],
                    "question_ids": sorted(VIDEO_QUESTIONS.keys()),
                },
            )
            summary["probes"]["video"] = result
        except Exception as exc:
            status, details, endpoint = extract_error_details(exc)
            files_api["setup_error"] = {
                "error_type": type(exc).__name__,
                "status": status,
                "details": details,
                "endpoint": endpoint,
            }
            summary["probes"].setdefault(
                "video",
                {
                    "status": status,
                    "ok": False,
                    "raw_file": None,
                    "error_type": type(exc).__name__,
                    "error": details,
                    "usage": None,
                    "answers": None,
                    "observations": {},
                },
            )
        finally:
            if uploaded is not None and getattr(uploaded, "name", None):
                delete_started = time.perf_counter()
                try:
                    client.files.delete(name=uploaded.name)
                    files_api["delete_ok"] = True
                except Exception as exc:
                    files_api["delete_ok"] = False
                    files_api["delete_error_type"] = type(exc).__name__
                files_api["delete_latency_ms"] = round(
                    (time.perf_counter() - delete_started) * 1000, 1
                )
                try:
                    client.files.get(name=uploaded.name)
                    files_api["delete_verified_gone"] = False
                except Exception as exc:
                    code = getattr(exc, "code", None) or getattr(exc, "status_code", None)
                    message = str(exc).lower()
                    files_api["delete_verified_gone"] = bool(
                        code == 404
                        or "not_found" in message
                        or "not found" in message
                        or "may not exist" in message
                    )
                    files_api["delete_verify_error_type"] = type(exc).__name__
                try:
                    listed = list(client.files.list())
                    matches = sum(
                        1
                        for item in listed
                        if getattr(item, "display_name", None) == "gemini-d2-probe-video"
                    )
                    files_api["files_list_after_delete"] = {
                        "total_files": len(listed),
                        "probe_video_matches": matches,
                    }
                except Exception as exc:
                    files_api["files_list_after_delete_error_type"] = type(exc).__name__
        summary["files_api"] = files_api
        save_summary()

    if "error" in probes:
        input_payload = [
            {
                "type": "text",
                "text": "Answer the question about the attached image.",
            },
            {
                "type": "image",
                "data": image_b64,
                "mime_type": "application/octet-stream",
                "resolution": "low",
            },
        ]
        result, _, _ = call_decision(
            client,
            "error_octet_stream",
            "google-gemini-d2-error-octet-stream",
            out_dir,
            input_payload,
            ERROR_QUESTIONS,
            {
                "input_blocks": [
                    {"type": "text", "sample": "attached image"},
                    {
                        "type": "image",
                        "mime_type": "application/octet-stream",
                        "resolution": "low",
                        "data_encoding": "inline_base64",
                        "data_bytes": frame_path.stat().st_size,
                    },
                ],
                "question_ids": sorted(ERROR_QUESTIONS.keys()),
                "expected": "HTTP 4xx error for wrong MIME type",
            },
        )
        summary["probes"]["error_octet_stream"] = result
        save_summary()

    print("\nSummary fixture:", summary_path.name)
    print(
        "Totals:",
        json.dumps(summary.get("totals", {}), ensure_ascii=False),
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
